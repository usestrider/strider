import { assert, describe, it } from "@effect/vitest"
import * as Cache from "effect/Cache"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import { TestClock } from "effect/testing"
import { runInNewContext } from "node:vm"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Operation from "../src/internal/operation.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Capture from "../src/internal/webkitAdapter/capture.ts"
import * as Evaluation from "../src/internal/webkitAdapter/evaluation.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import * as Envelope from "../src/internal/webkitEnvelope.ts"
import * as Utility from "../src/internal/webkitUtility.ts"
import * as WebKitWire from "../src/internal/webkitWire.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"
import type * as Runtime from "../src/webkit-stock-protocol/Runtime.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"

const fixture = Effect.fnUntraced(function*(stage = "call", retireInReply = false) {
  const buffer = yield* Kit.makeFactBuffer(() => Effect.void)
  const sent = yield* Deferred.make<void>()
  let calls = 0
  let interrupted = 0
  const ids = Kit.makeIds()
  const id = ids.realm()
  let state!: State.State
  const realm = {
    id,
    ended: false,
    target: { page: { closing: undefined, context: { removing: false } } },
    pending: false,
    held: [],
    document: { id: ids.document() },
    session: {
      send: (command: { method: string }) =>
        Effect.suspend(() => {
          calls++
          const blocked = stage === "helper" || stage === "anchor" ?
            "Runtime.evaluate"
            : stage === "properties"
            ? "Runtime.getProperties"
            : "Runtime.callFunctionOn"
          if (command.method === blocked) {
            if (retireInReply) {
              realm.ended = true
              return Effect.succeed({
                result: { value: "{\"batch\":0,\"value\":{\"type\":\"number\",\"value\":1}}" }
              })
            }
            return Effect.andThen(Deferred.succeed(sent, undefined), Effect.never).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interrupted++
                })
              )
            )
          }
          return Effect.succeed({
            result: { objectId: "batch", value: "{\"batch\":1,\"value\":{\"type\":\"node\",\"nodeIndex\":0}}" }
          })
        })
    }
  } as unknown as State.RealmEntry
  const helpers = yield* Cache.make({
    capacity: 4,
    lookup: () =>
      stage === "helper"
        ? Evaluation.installHelper(state, id) :
        Effect.succeed("helper")
  })
  const anchors = yield* Cache.make({ capacity: 4, lookup: (key: string) => Evaluation.makeAnchor(state, key) })
  state = { buffer, ids, realms: new Map([[id, realm]]), helpers, anchors } as unknown as State.State
  const run = Evaluation.evaluate(state, id, {
    functionDeclaration: "() => 1",
    arguments: [],
    result: stage === "anchor" ? "handle" : "value",
    group: stage === "anchor" ? "group" : undefined,
    awaitPromise: true,
    userActivation: false
  })
  const retire = Effect.sync(() => {
    Kit.removeRealm(buffer, realm, new Target.RealmDestroyed({}), () => {})
  }).pipe(Effect.andThen(buffer.flush))
  return { state, id, run, retire, sent, realm, buffer, calls: () => calls, interrupted: () => interrupted }
})

describe("WebKit evaluation retirement", () => {
  for (const stage of ["call", "helper", "anchor", "properties"] as const) {
    it.live(`interrupts unanswered ${stage} work when its captured realm retires`, () =>
      Effect.gen(function*() {
        const f = yield* fixture(stage)
        const fiber = yield* Effect.forkChild(Effect.result(f.run))
        yield* Deferred.await(f.sent)
        yield* f.retire
        const result = yield* Fiber.join(fiber)
        assert.strictEqual(result._tag, "Failure")
        if (result._tag === "Failure") assert.strictEqual(result.failure.reason._tag, "Gone")
        assert.strictEqual(f.interrupted(), 1)
      }).pipe(Effect.scoped, Effect.timeout("1 second")))
  }

  it.live("rejects retirement ordered before a successful reply without a flush", () =>
    Effect.gen(function*() {
      const f = yield* fixture("call", true)
      const result = yield* Effect.result(f.run)
      assert.strictEqual(result._tag, "Failure")
      assert.strictEqual(f.calls(), 1)
    }).pipe(Effect.scoped))

  it.effect("keeps the insertion result when the page closes before its successful reply", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire)
      Object.assign(f.realm, { session: client.root })
      const inserted = JSON.stringify({ _tag: "Inserted", inserted: true, declined: false })
      const running = yield* Evaluation.evaluate(f.state, f.id, {
        functionDeclaration: Engine.run,
        arguments: [{
          _tag: "Value",
          value: {
            type: "string",
            value: JSON.stringify({
              op: "insert",
              text: "After",
              beforeInput: false
            })
          }
        }],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(Effect.result, Effect.forkChild)
      const sent = yield* browser.next
      assert.strictEqual(sent.method, "Runtime.callFunctionOn")
      Kit.removeRealm(f.buffer, f.realm, new Target.PageClosed({ by: "script" }), () => {})
      yield* f.buffer.flush
      yield* browser.receive({
        id: sent.id,
        result: {
          result: {
            type: "string",
            value: JSON.stringify({
              batch: 0,
              value: { type: "string", value: inserted }
            })
          }
        }
      })
      const result = yield* Fiber.join(running)
      assert.strictEqual(result._tag, "Success")
      if (result._tag === "Success") {
        assert.deepStrictEqual(result.success, { _tag: "Value", value: { type: "string", value: inserted } })
      }
    }))

  it.effect("fails a by-value node result when its page closes during batch release", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire)
      Object.assign(f.realm, { session: client.root })
      const running = yield* Evaluation.evaluate(f.state, f.id, {
        functionDeclaration: "() => document.body",
        arguments: [],
        result: "value",
        awaitPromise: false,
        userActivation: false
      }).pipe(Effect.result, Effect.forkChild)
      const call = yield* browser.next
      yield* browser.receive({
        id: call.id,
        result: {
          result: { type: "string", value: JSON.stringify({ batch: 1, value: { type: "node", nodeIndex: 0 } }) }
        }
      })
      const batch = yield* browser.next
      assert.strictEqual(batch.params?.functionDeclaration, Utility.takeNodes)
      yield* browser.receive({ id: batch.id, result: { result: { type: "object", objectId: "batch" } } })
      const read = yield* browser.next
      assert.strictEqual(read.method, "Runtime.getProperties")
      yield* browser.receive({
        id: read.id,
        result: { properties: [{ name: "0", value: { type: "object", subtype: "node", objectId: "body" } }] }
      })
      const release = yield* browser.next
      assert.strictEqual(release.method, "Runtime.releaseObject")
      Kit.removeRealm(f.buffer, f.realm, new Target.PageClosed({ by: "script" }), () => {})
      yield* f.buffer.flush
      const result = yield* Fiber.join(running)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") assert.strictEqual(result.failure.reason._tag, "Gone")
    }).pipe(Effect.scoped))

  it.effect("keeps the command timeout when a page its script closed never answers", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const browser = yield* makeBrowser
      const replyClock = yield* Effect.service(Clock.Clock)
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire, { replyClock })
      Object.assign(f.realm, { session: client.root })
      const running = yield* f.run.pipe(Protocol.withCommandTimeout("100 millis"), Effect.flip, Effect.forkChild)
      yield* browser.next
      Kit.removeRealm(f.buffer, f.realm, new Target.PageClosed({ by: "script" }), () => {})
      yield* f.buffer.flush
      assert.isUndefined(running.pollUnsafe())
      yield* TestClock.adjust("100 millis")
      const failure = yield* Fiber.join(running)
      assert.strictEqual(failure.reason._tag, "Protocol")
      if (failure.reason._tag === "Protocol") assert.strictEqual(failure.reason.error.reason._tag, "NoReply")
    }).pipe(Effect.scoped))

  it.live("ends a pending call that returns a handle when its page's script closes the page", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const fiber = yield* Evaluation.evaluate(f.state, f.id, {
        functionDeclaration: "() => document",
        arguments: [],
        result: "handle",
        awaitPromise: true,
        userActivation: false
      }).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(f.sent)
      Kit.removeRealm(f.buffer, f.realm, new Target.PageClosed({ by: "script" }), () => {})
      yield* f.buffer.flush
      const failure = yield* Fiber.join(fiber)
      assert.strictEqual(failure.reason._tag, "Gone")
      assert.strictEqual(f.interrupted(), 1)
    }).pipe(Effect.scoped, Effect.timeout("1 second")))

  it.live("ends a pending caller evaluation on page closure without dispatching it again", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const fiber = yield* Effect.forkChild(Effect.result(f.run))
      yield* Deferred.await(f.sent)
      Kit.removeRealm(f.buffer, f.realm, new Target.PageClosed({ by: "command" }), () => {})
      yield* f.buffer.flush
      const result = yield* Fiber.join(fiber)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") assert.strictEqual(result.failure.reason._tag, "Gone")
      assert.strictEqual(f.calls(), 1)
      assert.strictEqual(f.interrupted(), 1)
    }).pipe(Effect.scoped, Effect.timeout("1 second")))

  it.live("does not retire on unrelated or same-document flushes and preserves interruption", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const fiber = yield* Effect.forkChild(f.run)
      yield* Deferred.await(f.sent)
      Kit.removeRealm(
        f.buffer,
        { ...f.realm, id: "another-realm" as Target.RealmId },
        new Target.RealmDestroyed({}),
        () => {}
      )
      f.buffer.emit({
        _tag: "DocumentUrlChanged",
        document: f.realm.document!.id,
        url: "https://example.test/#fragment" as never,
        navigation: "navigation" as never,
        via: "fragment"
      })
      yield* f.buffer.flush
      assert.isFalse(f.realm.ended)
      assert.strictEqual(f.interrupted(), 0)
      yield* Fiber.interrupt(fiber)
      assert.strictEqual(f.interrupted(), 1)
    }).pipe(Effect.scoped))

  it.effect("keeps the caller's original timeout and interrupts its unanswered call", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const fiber = yield* Effect.forkChild(Effect.result(f.run.pipe(Effect.timeout("100 millis"))))
      yield* Deferred.await(f.sent)
      yield* TestClock.adjust("99 millis")
      assert.strictEqual(f.interrupted(), 0)
      yield* f.buffer.flush
      yield* TestClock.adjust("1 millis")
      const result = yield* Fiber.join(fiber)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") assert.strictEqual(result.failure._tag, "TimeoutError")
      assert.strictEqual(f.interrupted(), 1)
      assert.strictEqual(f.calls(), 1)
    }).pipe(Effect.scoped))

  for (const terminal of ["success", "failure", "sessionEnded"] as const) {
    it.effect(`preserves protocol abandonment and late ${terminal} cleanup after retirement`, () =>
      Effect.gen(function*() {
        const f = yield* fixture()
        const browser = yield* makeBrowser
        const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire)
        Object.assign(f.realm, { session: client.root })
        const outcomes: Array<string> = []
        const fiber = yield* Effect.forkChild(Effect.result(f.run.pipe(
          Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
            outcomes.push(outcome)
          })
        )))
        const command = yield* browser.next
        assert.strictEqual(command.method, "Runtime.callFunctionOn")
        yield* f.retire
        assert.strictEqual((yield* Fiber.join(fiber))._tag, "Failure")
        assert.deepStrictEqual(outcomes, [])
        if (terminal === "sessionEnded") {
          yield* browser.lose("closed")
          yield* client.closed
        } else {
          yield* browser.receive(
            terminal === "success"
              ? { id: command.id, result: { result: { type: "object", objectId: "late-object" } } }
              : { id: command.id, error: { code: -32000, message: "realm gone" } }
          )
          yield* browser.delivered
        }
        assert.deepStrictEqual(outcomes, [terminal])
        if (terminal === "success") {
          const release = yield* browser.next
          assert.strictEqual(release.method, "Runtime.releaseObject")
          assert.deepStrictEqual(release.params, { objectId: "late-object" })
          yield* browser.receive({ id: release.id, result: {} })
        }
        yield* browser.delivered
        assert.strictEqual(yield* browser.pending, 0)
      }).pipe(Effect.scoped))
  }

  it.effect("recognizes a missing injected script before the realm retirement event arrives", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire)
      Object.assign(f.realm, { session: client.root })
      const fiber = yield* Effect.forkChild(Effect.result(f.run))
      const command = yield* browser.next
      assert.strictEqual(command.method, "Runtime.callFunctionOn")
      // Navigation can invalidate the inspector object before the document-commit event retires its realm.
      yield* browser.receive({
        id: command.id,
        error: { code: -32000, message: "Missing injected script for given objectId" }
      })
      const result = yield* Fiber.join(fiber)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") assert.strictEqual(result.failure.reason._tag, "Gone")
    }).pipe(Effect.scoped))

  it.live("rejects a realm already retired before dispatch", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      yield* f.retire
      const result = yield* Effect.result(f.run)
      assert.strictEqual(result._tag, "Failure")
      assert.strictEqual(f.interrupted(), 0)
      assert.strictEqual(f.calls(), 0)
    }).pipe(Effect.scoped, Effect.timeout("1 second")))
})

describe("WebKit evaluation stack reads", () => {
  for (const end of ["deadline", "interruption"] as const) {
    it.effect(`preserves ${end} while reading a thrown Error's stack`, () =>
      Effect.gen(function*() {
        const f = yield* fixture()
        const browser = yield* makeBrowser
        const clock = yield* Effect.service(Clock.Clock)
        const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire, { replyClock: clock })
        Object.assign(f.realm, { session: client.root })
        const bounded = BoundedAdapter.make({
          evaluate: (id, call) => Evaluation.evaluate(f.state, id, call)
        } as Adapter.AdapterConnection)
        const operationClock = BrowserClock.fromClock(clock)
        const fiber = yield* Effect.forkChild(Effect.result(
          bounded.evaluate(f.id, {
            functionDeclaration: "() => { throw new Error(\"original\") }",
            arguments: [],
            result: "value",
            awaitPromise: true,
            userActivation: false
          }).pipe(
            Operation.named("Page.evaluate"),
            Deadline.within("100 millis"),
            // Let the protocol timer win at the shared deadline. Both timers use the same monotonic time.
            Effect.provideService(BrowserClock.CurrentClock, { now: operationClock.now, sleep: () => Effect.never })
          )
        ))
        const evaluation = yield* browser.next
        yield* browser.receive({
          id: evaluation.id,
          result: {
            wasThrown: true,
            result: { type: "object", subtype: "error", objectId: "thrown-error", description: "Error: original" }
          }
        })
        const read = yield* browser.next
        assert.strictEqual(read.method, "Runtime.callFunctionOn")
        assert.strictEqual(read.params?.objectId, "thrown-error")
        if (end === "interruption") {
          yield* Fiber.interrupt(fiber)
          const exit = yield* Fiber.await(fiber)
          assert.isTrue(Exit.hasInterrupts(exit))
        } else {
          yield* TestClock.adjust("100 millis")
          const result = yield* Fiber.join(fiber)
          assert.strictEqual(result._tag, "Failure", "the stack-read deadline must not become an Exception result")
          if (result._tag === "Failure") {
            assert.isTrue(Deadline.isTimeout(result.failure))
            if (Deadline.isTimeout(result.failure)) assert.strictEqual(result.failure.operation, "Page.evaluate")
          }
        }
      }).pipe(Effect.scoped))
  }
})

/**
 * A function's declaration crosses the attached inspector inside `Target.sendMessageToTarget`, JSON-encoded twice,
 * in one WebSocket message, and libsoup closes a socket whose incoming message is over 128 KiB.
 */
describe("WebKit evaluation packets", () => {
  const budget = 128 * 1024 - 2048

  const sendThroughWire = Effect.fnUntraced(function*(functionDeclaration: string) {
    const ids = Kit.makeIds()
    const id = ids.realm()
    const packets: Array<string> = []
    let next = 0
    const realm = {
      id,
      ended: false,
      target: { page: { closing: undefined, context: { removing: false } } },
      pending: false,
      held: [],
      document: { id: ids.document() },
      session: {
        send: (command: { readonly method: string; readonly params: unknown }) =>
          Effect.sync(() => {
            // What the attached transport writes to the page's WebSocket
            const envelope = WebKitWire.encode(
              ++next,
              command.method,
              command.params,
              WebKitWire.targetKey("1-1", "page-8")
            )
            packets.push(Envelope.unwrap(envelope)!.message)
            return {
              result: { type: "string", value: "{\"batch\":0,\"value\":{\"type\":\"string\",\"value\":\"done\"}}" }
            }
          })
      }
    } as unknown as State.RealmEntry
    const state = {
      buffer: yield* Kit.makeFactBuffer(() => Effect.void),
      ids,
      realms: new Map([[id, realm]]),
      helpers: yield* Cache.make({ capacity: 4, lookup: () => Effect.succeed("helper") }),
      anchors: yield* Cache.make({ capacity: 4, lookup: () => Effect.succeed("anchor") })
    } as unknown as State.State
    const result = yield* Evaluation.evaluate(state, id, {
      functionDeclaration,
      arguments: [],
      result: "value",
      awaitPromise: true,
      userActivation: false
    })
    assert.deepStrictEqual(result, { _tag: "Value", value: { type: "string", value: "done" } })
    const sizes = packets.map((packet) => new TextEncoder().encode(packet).length)
    // The commands the page receives, and the text they carry, in order
    const commands = packets.map((packet) =>
      JSON.parse((JSON.parse(packet) as { readonly params: { readonly message: string } }).params.message) as {
        readonly params: {
          readonly functionDeclaration: string
          readonly arguments: ReadonlyArray<{ value?: unknown }>
        }
      }
    )
    const sent = commands.length === 1
      ? commands[0]!.params.functionDeclaration
      : commands.slice(0, -1).sort((a, b) =>
        Number(a.params.arguments[1]!.value) - Number(b.params.arguments[1]!.value)
      ).map((command) => command.params.arguments[2]!.value).join("")
    return { sizes, sent, commands }
  })

  it.effect("sends the engine's install in packets under the inspector's limit", () =>
    Effect.gen(function*() {
      const { sizes, sent } = yield* sendThroughWire(Engine.install)
      for (const size of sizes) assert.isBelow(size, budget)
      assert.include(sent, Engine.install)
    }).pipe(Effect.scoped))

  it.effect("sends a 1 MiB declaration of escaped and non-ASCII text in parts under the limit, whole", () =>
    Effect.gen(function*() {
      const unit = "\"\\\n\t\u0001é漢😀 '`"
      const body = unit.repeat(Math.ceil((1024 * 1024) / unit.length))
      const declaration = `function() { return ${JSON.stringify(body)}.length }`
      const { sizes, sent } = yield* sendThroughWire(declaration)
      assert.isAbove(sizes.length, 2)
      for (const size of sizes) assert.isBelow(size, budget)
      assert.strictEqual(sent, declaration)
    }).pipe(Effect.scoped))

  it.effect("sends a declaration that fits one message in one command, as before", () =>
    Effect.gen(function*() {
      const declaration = `() => { /*${"x".repeat(70_000)}*/ return 42 }`
      const { sizes, sent } = yield* sendThroughWire(declaration)
      assert.strictEqual(sizes.length, 1)
      assert.isBelow(sizes[0]!, budget)
      assert.include(sent, declaration)
    }).pipe(Effect.scoped))

  it.effect("sends a small declaration in one command, as it is", () =>
    Effect.gen(function*() {
      const { sizes, sent } = yield* sendThroughWire("() => 1")
      assert.strictEqual(sizes.length, 1)
      assert.include(sent, "(() => 1)")
    }).pipe(Effect.scoped))
})

describe("WebKit image encoding lifecycle", () => {
  for (const outcome of ["failure", "interruption"] as const) {
    it.live(`releases uploaded image parts after ${outcome} while staging`, () =>
      Effect.gen(function*() {
        const f = yield* fixture()
        const maps: Array<Map<unknown, unknown>> = []
        class ObservedMap extends Map<unknown, unknown> {
          constructor() {
            super()
            maps.push(this)
          }
        }
        const helper = runInNewContext(Utility.source, { Map: ObservedMap })
        const staged = yield* Deferred.make<void>()
        Object.assign(f.realm, {
          session: {
            send: Effect.fnUntraced(
              function*(command: { params: { functionDeclaration: string; arguments: Array<{ value: unknown }> } }) {
                const params = command.params
                const fn = runInNewContext(`(${params.functionDeclaration})`)
                fn.apply(helper, params.arguments.map((arg) => arg.value))
                if (params.functionDeclaration === Utility.stage) {
                  yield* Deferred.succeed(staged, undefined)
                  if (outcome === "failure") {
                    return yield* Effect.fail(
                      new Protocol.ProtocolError({
                        reason: new Protocol.Rejected({
                          method: "Runtime.callFunctionOn",
                          reason: "Unrecognized",
                          code: -32000,
                          description: "stage refused"
                        })
                      })
                    )
                  }
                  return yield* Effect.never
                }
                return { result: { type: "undefined" } }
              }
            )
          }
        })
        const fiber = yield* Effect.forkChild(Effect.result(Evaluation.encodeImage(
          f.state,
          f.id,
          { base64: "AAAA", type: "image/png" },
          "image/jpeg",
          1,
          "screenshot.format"
        )))
        yield* Deferred.await(staged)
        if (outcome === "interruption") yield* Fiber.interrupt(fiber)
        else yield* Fiber.join(fiber)
        assert.strictEqual(maps.reduce((total, map) => total + map.size, 0), 0)
      }).pipe(Effect.scoped, Effect.timeout("1 second")))
  }

  for (const outcome of ["failure", "interruption"] as const) {
    it.live(`releases a large function's staged parts after ${outcome} while staging`, () =>
      Effect.gen(function*() {
        const f = yield* fixture()
        const maps: Array<Map<unknown, unknown>> = []
        class ObservedMap extends Map<unknown, unknown> {
          constructor() {
            super()
            maps.push(this)
          }
        }
        const helper = runInNewContext(Utility.source, { Map: ObservedMap })
        const staging = yield* Deferred.make<void>()
        let stages = 0
        let key: unknown
        Object.assign(f.realm, {
          session: {
            send: Effect.fnUntraced(
              function*(command: { params: { functionDeclaration: string; arguments: Array<{ value: unknown }> } }) {
                const params = command.params
                if (params.functionDeclaration !== Utility.stage) {
                  runInNewContext(`(${params.functionDeclaration})`).apply(
                    helper,
                    params.arguments.map((arg) => arg.value)
                  )
                  return { result: { type: "undefined" } }
                }
                // The first part arrives at once; the others are still on their way when the upload ends
                if (stages++ > 0) return yield* Effect.never
                key = params.arguments[0]!.value
                runInNewContext(`(${params.functionDeclaration})`).apply(
                  helper,
                  params.arguments.map((arg) => arg.value)
                )
                yield* Deferred.succeed(staging, undefined)
                if (outcome === "interruption") return yield* Effect.never
                return yield* Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: "Runtime.callFunctionOn",
                      reason: "Unrecognized",
                      code: -32000,
                      description: "stage refused"
                    })
                  })
                )
              }
            )
          }
        })
        const fiber = yield* Effect.forkChild(Effect.result(Evaluation.evaluate(f.state, f.id, {
          functionDeclaration: `() => ${JSON.stringify("x".repeat(200_000))}.length`,
          arguments: [],
          result: "value",
          group: undefined,
          awaitPromise: true,
          userActivation: false
        })))
        yield* Deferred.await(staging)
        if (outcome === "interruption") yield* Fiber.interrupt(fiber)
        else yield* Fiber.join(fiber)
        assert.strictEqual(maps.reduce((total, map) => total + map.size, 0), 0)
        // A part that arrives after its release is dropped
        helper.stage(key, 1, "late")
        assert.strictEqual(maps.reduce((total, map) => total + map.size, 0), 0)
      }).pipe(Effect.scoped, Effect.timeout("1 second")))
  }

  it.live("reports a realm destroyed during encoding as Gone", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const fiber = yield* Effect.forkChild(Effect.result(Evaluation.encodeImage(
        f.state,
        f.id,
        { base64: "", type: "image/png" },
        "image/jpeg",
        0,
        "screenshot.format"
      )))
      yield* Deferred.await(f.sent)
      yield* f.retire
      const result = yield* Fiber.join(fiber)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") assert.strictEqual(result.failure.reason._tag, "Gone")
    }).pipe(Effect.scoped, Effect.timeout("1 second")))
})

describe("WebKit background upload releases", () => {
  for (const end of ["timeout", "realm", "page"] as const) {
    it.effect(`ends unanswered releases on ${end} while the connection stays open`, () =>
      Effect.gen(function*() {
        const f = yield* fixture()
        const browser = yield* makeBrowser
        const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire, {
          replyClock: yield* Effect.service(Clock.Clock)
        })
        Object.assign(f.realm, { session: client.root })
        const finished = yield* Deferred.make<void>()
        let active = 0
        let completed = 0
        const start = f.buffer.start
        Object.assign(f.buffer, {
          start: (work: Effect.Effect<unknown, unknown>) => {
            active++
            start(work.pipe(Effect.ensuring(Effect.gen(function*() {
              active--
              completed++
              if (completed === 3) yield* Deferred.succeed(finished, undefined)
            }))))
          }
        })
        for (let i = 0; i < 3; i++) {
          const upload = yield* Effect.forkChild(Evaluation.encodeImage(
            f.state,
            f.id,
            { base64: "AAAA", type: "image/png" },
            "image/jpeg",
            1,
            "screenshot.format"
          ))
          const stage = yield* browser.next
          assert.strictEqual(stage.params?.functionDeclaration, Utility.stage)
          yield* Fiber.interrupt(upload)
          const release = yield* browser.next
          assert.strictEqual(release.params?.functionDeclaration, Utility.release)
        }
        // Each cancellation starts a release; none of these commands has been answered.
        assert.strictEqual(active, 3)
        if (end === "timeout") yield* TestClock.adjust("31 seconds")
        else {
          Kit.removeRealm(
            f.buffer,
            f.realm,
            end === "page" ? new Target.PageClosed({ by: "command" }) : new Target.RealmDestroyed({}),
            () => {}
          )
          yield* f.buffer.flush
        }
        yield* Deferred.await(finished)
        assert.strictEqual(active, 0)
        assert.strictEqual(completed, 3)
      }).pipe(Effect.scoped))
  }
})

describe("WebKit primitive remote objects", () => {
  const cases: ReadonlyArray<readonly [string, Runtime.RemoteObject, Adapter.RemoteValue]> = [
    ["-0 from description", { type: "number", value: 0, description: "-0" }, { type: "number", value: "-0" }],
    ["+0", { type: "number", value: 0, description: "0" }, { type: "number", value: 0 }],
    ["NaN", { type: "number", value: null, description: "NaN" }, { type: "number", value: "NaN" }],
    ["Infinity", { type: "number", value: null, description: "Infinity" }, { type: "number", value: "Infinity" }],
    ["-Infinity", { type: "number", value: null, description: "-Infinity" }, { type: "number", value: "-Infinity" }],
    ["missing-description -0", { type: "number", value: -0 }, { type: "number", value: "-0" }]
  ]

  it.effect("preserves special numbers across handle, thrown, and consoleArguments paths", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      let reply!: { readonly result: Runtime.RemoteObject; readonly wasThrown?: boolean }
      Object.assign(f.realm, {
        session: {
          send: () => Effect.sync(() => reply)
        }
      })

      for (const [label, object, expected] of cases) {
        reply = { result: object }
        const held = yield* Evaluation.evaluate(f.state, f.id, {
          functionDeclaration: "() => 0",
          arguments: [],
          result: "handle",
          awaitPromise: false,
          userActivation: false
        })
        assert.deepStrictEqual(held, { _tag: "Value", value: expected }, `handle: ${label}`)

        reply = { wasThrown: true, result: object }
        const thrown = yield* Evaluation.evaluate(f.state, f.id, {
          functionDeclaration: "() => { throw 0 }",
          arguments: [],
          result: "value",
          awaitPromise: false,
          userActivation: false
        })
        assert.strictEqual(thrown._tag, "Exception", `thrown tag: ${label}`)
        if (thrown._tag === "Exception") {
          assert.deepStrictEqual(thrown.exception, expected, `thrown: ${label}`)
        }
      }

      const args = Evaluation.consoleArguments(f.state, f.realm, cases.map(([, object]) => object))
      assert.deepStrictEqual(args.values, cases.map(([, , expected]) => expected))
    }).pipe(Effect.scoped))
})

describe("WebKit screenshot omitBackground", () => {
  it.effect("ignores omitBackground for JPEG screenshots and keeps refusing it for PNG and WebP", () =>
    Effect.gen(function*() {
      const buffer = yield* Kit.makeFactBuffer(() => Effect.void)
      const ids = Kit.makeIds()
      const pageId = ids.navigable()
      const documentId = ids.document()
      const realmId = ids.realm()
      const commands: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
      const session = {
        send: (command: { readonly method: string; readonly params: Record<string, unknown> }) =>
          Effect.sync(() => {
            commands.push(command)
            if (command.method === "Page.snapshotRect") {
              return { dataURL: "data:image/png;base64,AAAA" }
            }
            if (
              command.method === "Runtime.callFunctionOn" &&
              command.params.functionDeclaration === Utility.encodeImage
            ) {
              return { result: { type: "string", value: "AA==" } }
            }
            return { result: { type: "undefined" } }
          })
      }
      const page = {
        id: pageId,
        ended: false,
        closing: undefined,
        context: { removing: false },
        main: { document: undefined as unknown },
        target: undefined as unknown
      }
      const target = { session, ended: false, page }
      page.target = target
      const document = { id: documentId, realms: new Set<State.RealmEntry>() }
      page.main.document = document
      const realm = {
        id: realmId,
        ended: false,
        world: { _tag: "Main" as const },
        target,
        document,
        session
      } as unknown as State.RealmEntry
      document.realms.add(realm)
      const helpers = yield* Cache.make({ capacity: 4, lookup: () => Effect.succeed("helper") })
      const state = {
        buffer,
        ids,
        pages: new Map([[pageId, page]]),
        endedPages: new Map(),
        documents: new Map([[documentId, document]]),
        realms: new Map([[realmId, realm]]),
        helpers
      } as unknown as State.State
      const clip = Option.some({ x: 0, y: 0, width: 20, height: 20 })
      const jpeg = yield* Capture.screenshot(state, pageId, {
        format: "jpeg",
        quality: Option.some(90),
        clip,
        fullPage: false,
        scale: "device",
        clipScale: 1,
        omitBackground: true
      })
      assert.deepStrictEqual(Array.from(jpeg), [0])
      assert.isTrue(commands.some((command) => command.method === "Page.snapshotRect"))
      const encode = commands.find((command) =>
        command.method === "Runtime.callFunctionOn" &&
        command.params.functionDeclaration === Utility.encodeImage
      )
      assert.isDefined(encode)
      assert.deepStrictEqual(
        (encode!.params.arguments as ReadonlyArray<{ readonly value?: unknown }>).slice(1),
        [{ value: "image/png" }, { value: "image/jpeg" }, { value: 0.9 }]
      )
      const sentBefore = commands.length
      for (
        const [format, quality] of [
          ["png", Option.none()],
          ["webp", Option.some(90)]
        ] as const
      ) {
        const error = yield* Capture.screenshot(state, pageId, {
          format,
          quality,
          clip,
          fullPage: false,
          scale: "device",
          clipScale: 1,
          omitBackground: true
        }).pipe(Effect.flip)
        assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "screenshot.omitBackground" })
      }
      assert.strictEqual(commands.length, sentBefore)
    }).pipe(Effect.scoped))
})
