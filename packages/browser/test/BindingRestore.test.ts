/** Where a binding's answers go as a page is restored from the back/forward cache, on an adapter that stands in. */
import { assert, it } from "@effect/vitest"
import { Browser, Target } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as vm from "node:vm"
import * as Adapter from "../src/internal/adapter.ts"
import { install, namesOf } from "../src/internal/bindings.ts"
import * as Serializer from "../src/internal/pageSerializer.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

const schemas = { arguments: Schema.Tuple([]), result: Schema.Int }

const nothing = { _tag: "Value" as const, value: { type: "undefined" as const } }
/** What a document that has taken an answer says. */
const taken = { _tag: "Value" as const, value: { type: "boolean" as const, value: true } }
/** What a send fails with where no reply comes. */
const unanswered = new Adapter.AdapterError({
  reason: {
    _tag: "Protocol",
    error: new Protocol.ProtocolError({
      reason: new Protocol.NoReply({ method: "Runtime.callFunctionOn", timeout: Duration.seconds(1) })
    })
  }
})

/**
 * A page whose one document has a realm that each restore replaces. `answering` says what becomes of an answer sent
 * to a realm, and `named` what the document answers when asked for its name.
 */
const restoring = (
  answering: (realm: Target.RealmId, value: unknown) => Effect.Effect<boolean | "unanswered" | "threw">
) => {
  const state = {
    realm: Target.RealmId.make("realm-0"),
    named: "",
    document: undefined as Target.DocumentId | undefined,
    swept: undefined as Deferred.Deferred<void> | undefined,
    /** The realm and the call's number of each answer sent. */
    sent: [] as Array<string>,
    /** The value of each answer sent. */
    answers: [] as Array<unknown>
  }
  const realm: Adapter.AdapterConnection["realm"] = (document) =>
    Effect.sync(() => {
      state.document = document
      return state.realm
    })
  const evaluate: Adapter.AdapterConnection["evaluate"] = (realm, request) =>
    Effect.suspend((): ReturnType<Adapter.AdapterConnection["evaluate"]> => {
      const source = request.functionDeclaration
      if (source.includes(".settle(")) {
        state.sent.push(realm)
        const value = request.arguments[2]
        const sent = value?._tag === "Value" && "value" in value.value ? value.value.value : undefined
        state.answers.push(sent)
        return answering(realm, sent).pipe(Effect.flatMap((there) =>
          there === "unanswered"
            ? Effect.fail(unanswered)
            : there === "threw"
            ? Effect.succeed({ _tag: "Exception" as const } as never)
            : there
            ? Effect.succeed(taken)
            : Effect.fail(
              new Adapter.AdapterError({
                reason: {
                  _tag: "Gone",
                  target: { _tag: "Realm", id: realm },
                  reason: new Target.RealmDestroyed({})
                }
              })
            )
        ))
      }
      if (source.includes("let found = \"\"")) {
        return Effect.succeed({ _tag: "Value" as const, value: { type: "string" as const, value: state.named } })
      }
      if (source.includes(".resume()") && state.swept !== undefined) {
        return Deferred.succeed(state.swept, undefined).pipe(Effect.as(nothing))
      }
      return Effect.succeed(nothing)
    })
  return { state, realm, evaluate }
}

/** A call of the binding by the document that goes by `name`, from `realm`. */
const call = (bridge: Adapter.HostBridge, page: Target.NavigableId, realm: Target.RealmId, name: string) =>
  assert.isTrue(bridge.receive(
    realm,
    Effect.succeed(JSON.stringify([name, 1, { type: "array", value: [] }])),
    { _tag: "Frame", page, frame: page },
    { isAlive: () => true }
  ))

/** Lets every fiber that can run do so. */
const settle = Effect.gen(function*() {
  for (let i = 0; i < 100; i++) yield* Effect.yieldNow
})

/** Restores the page: its document gets `realm`, and the step runs until it has swept the document. */
const restore = Effect.fnUntraced(function*(
  emit: Adapter.Sink,
  state: ReturnType<typeof restoring>["state"],
  realm: string,
  named: string
) {
  state.realm = Target.RealmId.make(realm)
  state.named = named
  state.swept = yield* Deferred.make<void>()
  yield* emit({
    _tag: "NavigationEnded",
    navigation: realm as never,
    outcome: { _tag: "Restored", document: state.document! },
    evidence: "test"
  })
  yield* Deferred.await(state.swept)
})

it.effect("sends an answer again where its page was restored while it was on its way", () =>
  Effect.gen(function*() {
    const sending = yield* Deferred.make<void>()
    const arrived = yield* Deferred.make<void>()
    const delivered = yield* Deferred.make<void>()
    const { evaluate, realm, state } = restoring((realm) =>
      realm === "realm-0"
        // Gone by the time it arrives, though the page is back by then
        ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Deferred.await(arrived)), Effect.as(false))
        : Deferred.succeed(delivered, undefined).pipe(Effect.as(true))
    )
    yield* harness(
      (getBridge, emit) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* context.exposeBinding("answer", schemas, () => Effect.succeed(42))
          call(getBridge(), page.id, state.realm, "document")
          yield* Deferred.await(sending)
          yield* restore(emit, state, "realm-1", "1 document\n")
          yield* Deferred.succeed(arrived, undefined)
          yield* Deferred.await(delivered)
          assert.deepStrictEqual(state.sent, ["realm-0", "realm-1"])
        }),
      evaluate,
      { capture: false, realm }
    )
  }))

it.effect("keeps answers for the 64 documents that last went without theirs", () =>
  Effect.gen(function*() {
    const { evaluate, realm, state } = restoring((realm) => Effect.succeed(realm !== "realm-0"))
    yield* harness(
      (getBridge, emit) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* context.exposeBinding("answer", schemas, () => Effect.succeed(42))
          for (let i = 0; i <= 64; i++) {
            call(getBridge(), page.id, state.realm, `document-${i}`)
            yield* settle
          }
          assert.strictEqual(state.sent.length, 65)
          yield* restore(emit, state, "realm-1", "1 document-0\n")
          assert.strictEqual(state.sent.length, 65)
          yield* restore(emit, state, "realm-2", "1 document-1\n")
          assert.deepStrictEqual(state.sent.slice(65), ["realm-2"])
        }),
      evaluate,
      { capture: false, realm }
    )
  }))

/** What a call is rejected with where its answer can't reach the page. */
const refused = `Binding "answer" handler failed`

/** One call of a binding whose handler succeeds, then `test`, on the document `answering` speaks for. */
const answeringOneCall = Effect.fnUntraced(
  function*(
    answering: Parameters<typeof restoring>[0],
    test: (emit: Adapter.Sink, state: ReturnType<typeof restoring>["state"]) => Effect.Effect<void>
  ) {
    const { evaluate, realm, state } = restoring(answering)
    yield* harness(
      (getBridge, emit) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* context.exposeBinding("answer", schemas, () => Effect.succeed(42))
          call(getBridge(), page.id, state.realm, "document")
          yield* settle
          yield* test(emit, state)
        }),
      evaluate,
      { capture: false, realm }
    )
  }
)

it.effect("keeps an answer whose send goes unanswered for the next restore", () =>
  answeringOneCall(
    (realm) => Effect.succeed(realm === "realm-2" || "unanswered"),
    (emit, state) =>
      Effect.gen(function*() {
        // Neither taken as delivered nor followed by another answer
        assert.deepStrictEqual(state.sent, ["realm-0"])
        yield* restore(emit, state, "realm-1", "1 document\n")
        yield* restore(emit, state, "realm-2", "1 document\n")
        assert.deepStrictEqual(state.sent, ["realm-0", "realm-1", "realm-2"])
        assert.deepStrictEqual(state.answers, [42, 42, 42])
      })
  ))

it.effect("rejects the call where the page throws as its answer arrives", () =>
  answeringOneCall((_, value) => Effect.succeed(value !== 42 || "threw"), (_, state) =>
    Effect.sync(() => {
      assert.deepStrictEqual(state.sent, ["realm-0", "realm-0"])
      assert.deepStrictEqual(state.answers, [42, refused])
    })))

it.effect("rejects the call where the answer kept for a restored page is refused", () =>
  answeringOneCall(
    (realm, value) => Effect.succeed(realm === "realm-0" ? false : value !== 42 || "threw"),
    (emit, state) =>
      Effect.gen(function*() {
        yield* restore(emit, state, "realm-1", "1 document\n")
        yield* settle
        assert.deepStrictEqual(state.sent, ["realm-0", "realm-1", "realm-1"])
        assert.deepStrictEqual(state.answers, [42, 42, refused])
      })
  ))

it.effect("keeps the rejection for the next restore where it is refused too", () =>
  answeringOneCall((realm) => Effect.succeed(realm !== "realm-0" || "threw"), (emit, state) =>
    Effect.gen(function*() {
      assert.deepStrictEqual(state.sent, ["realm-0", "realm-0"])
      yield* restore(emit, state, "realm-1", "1 document\n")
      assert.deepStrictEqual(state.answers, [42, refused, refused])
    })))

it("names its document though another connection's binding gives no name", () => {
  const page = vm.createContext({ console, crypto: globalThis.crypto, performance })
  vm.runInContext(
    `this[Symbol.for("strider.binding.other.1")] = {}; const sent = []; const bridge = (text) => sent.push(text)
this.bridge = bridge; this.sent = sent`,
    page
  )
  vm.runInContext(`(${install.toString()})("f", "bridge", "mine.1", "binding", "", ${Serializer.source}); f()`, page)
  const [name] = JSON.parse(vm.runInContext("sent[0]", page))
  assert.isString(name)
  assert.isNotEmpty(name)
})

it("gives a restore the name its calls carry, which a page can't change", () => {
  const page = vm.createContext({ console, crypto: globalThis.crypto, performance })
  vm.runInContext("const sent = []; this.sent = sent; this.bridge = (text) => sent.push(text)", page)
  vm.runInContext(`(${install.toString()})("f", "bridge", "mine.1", "binding", "", ${Serializer.source})`, page)
  vm.runInContext(
    `const binding = this[Symbol.for("strider.binding.mine.1")]
Reflect.set(binding, "document", "another")
Reflect.defineProperty(binding, "document", { value: "another" })
f()`,
    page
  )
  const [name] = JSON.parse(vm.runInContext("sent[0]", page))
  assert.strictEqual(vm.runInContext(`(${namesOf("strider.binding.mine.", [1])})()`, page), `1 ${name}\n`)
})

it.effect("counts a document whose answer's send goes unanswered among the 64", () =>
  Effect.gen(function*() {
    const { evaluate, realm, state } = restoring((realm) => Effect.succeed(realm !== "realm-0" || "unanswered"))
    yield* harness(
      (getBridge, emit) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* context.exposeBinding("answer", schemas, () => Effect.succeed(42))
          for (let i = 0; i <= 64; i++) {
            call(getBridge(), page.id, state.realm, `document-${i}`)
            yield* settle
          }
          yield* restore(emit, state, "realm-1", "1 document-0\n")
          assert.strictEqual(state.sent.length, 65)
          yield* restore(emit, state, "realm-2", "1 document-1\n")
          assert.deepStrictEqual(state.sent.slice(65), ["realm-2"])
        }),
      evaluate,
      { capture: false, realm }
    )
  }))
