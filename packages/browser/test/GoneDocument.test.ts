import { assert, it } from "@effect/vitest"
import { Browser, Deadline, type Dialog, Target } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Runtime from "../src/internal/runtime.ts"

// An adapter can report a document gone before the model hears of what replaced it, or where nothing does.

type Reported = "document" | "sameRealm" | undefined

/** A page with one child frame, over an adapter that reports gone what `reported` says. */
const harness = Effect.fnUntraced(function*() {
  let sink!: (fact: Adapter.Fact) => Effect.Effect<void>
  let adapter!: Adapter.AdapterConnection
  const state = {
    /** Calls to the adapter's `realm`, `evaluate` and `contentFrame` for the operation under test. */
    calls: 0,
    reported: (_document: Target.DocumentId): Reported => undefined,
    beforeGone: Effect.void as Effect.Effect<void>,
    focusChild: false,
    contentFrameGone: false,
    realm: undefined as string | undefined
  }
  const documents = new Map<Target.RealmId, Target.DocumentId>()
  let childFrame!: Target.NavigableId
  let childDocument!: Target.DocumentId
  const gone = (target: Target.Description) =>
    Effect.fail(
      new Adapter.AdapterError({
        reason: {
          _tag: "Gone",
          target,
          reason: target._tag === "Realm" ? new Target.RealmDestroyed({}) : new Target.DocumentReplaced({})
        }
      })
    )
  const ids = Adapter.makeIds()
  // Past the fake's own, which counts from the same start
  for (let each = 0; each < 100; each++) {
    ids.document()
    ids.navigation()
  }
  const layer = BrowserImpl.layer((emit) => {
    sink = emit
    return Fake.connect([], { info: new Browser.Info(Fake.info), capabilities: capabilities() })(emit).pipe(
      Effect.map((fake): Adapter.AdapterConnection => {
        adapter = {
          ...fake,
          realm: (document) =>
            Effect.suspend(() => {
              state.calls++
              const id = (state.realm ?? `realm-${document}`) as Target.RealmId
              documents.set(id, document)
              return Effect.sleep("1 millis").pipe(
                Effect.andThen(
                  state.reported(document) === "document"
                    ? Effect.andThen(state.beforeGone, gone({ _tag: "Document", id: document }))
                    : Effect.succeed(id)
                )
              )
            }),
          evaluate: (realm, call): Effect.Effect<Adapter.RemoteResult, Adapter.AdapterError> =>
            Effect.suspend((): Effect.Effect<Adapter.RemoteResult, Adapter.AdapterError> => {
              if (call.functionDeclaration === Engine.install) {
                return Effect.succeed({ _tag: "Value", value: { type: "string", value: "installed" } } as const)
              }
              state.calls++
              const document = documents.get(realm)!
              if (state.reported(document) === "sameRealm") {
                return Effect.andThen(Effect.sleep("1 millis"), gone({ _tag: "Realm", id: realm }))
              }
              if (state.focusChild && document !== childDocument) {
                if (call.functionDeclaration === Engine.element) {
                  return Effect.succeed(
                    {
                      _tag: "Value",
                      value: { type: "node", node: { document, binding: "iframe" as never } }
                    } as const
                  )
                }
                return Effect.succeed(
                  {
                    _tag: "Value",
                    value: { type: "string", value: JSON.stringify({ _tag: "InFrame", selector: "iframe", index: 0 }) }
                  } as const
                )
              }
              if (call.functionDeclaration === Engine.element) {
                const inner = document === childDocument
                return Effect.succeed(
                  {
                    _tag: "Value",
                    value: inner || !call.arguments.some((each) => JSON.stringify(each).includes("identify"))
                      ? { type: "array", value: [] }
                      : {
                        type: "array",
                        value: [
                          { type: "node", node: { document, binding: "iframe" as never } },
                          { type: "string", value: "identity" },
                          { type: "string", value: "visible" }
                        ]
                      }
                  } as const
                )
              }
              return Effect.succeed(
                {
                  _tag: "Value",
                  value: JSON.stringify(call.arguments).includes("insert")
                    ? { type: "string", value: JSON.stringify({ _tag: "Inserted", inserted: true, declined: false }) }
                    : { type: "number", value: 0 }
                } as const
              )
            }),
          contentFrame: (node) =>
            Effect.suspend(() => {
              state.calls++
              return state.contentFrameGone
                ? Effect.andThen(Effect.sleep("1 millis"), gone({ _tag: "Document", id: node.document }))
                : Effect.succeed(Option.some(childFrame))
            })
        }
        return adapter
      })
    )
  })
  const context = yield* Layer.build(layer)
  const page = yield* Effect.provide(Browser.newPage({ dialogs: "leaveOpen" }), context)
  const { entry, runtime } = Handles.page(page)
  const current = (navigable: Target.NavigableId) => Effect.map(runtime.model.documentOf(navigable), Option.getOrThrow)

  /** Commits a new document in a frame, as a navigation's. */
  const commit = Effect.fnUntraced(
    function*(navigable: Target.NavigableId, replaced: Option.Option<Target.DocumentId>) {
      const document = ids.document()
      const navigation = ids.navigation()
      const url = "https://example.test/next" as never
      yield* sink({
        _tag: "NavigationStarted",
        navigation,
        navigable,
        url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      yield* sink({
        _tag: "DocumentCommitted",
        document,
        navigable,
        url,
        origin: "https://example.test",
        name: Option.none(),
        createdBy: { _tag: "Navigation", navigation },
        replaced,
        evidence: "test"
      })
      yield* sink({
        _tag: "NavigationEnded",
        navigation,
        outcome: { _tag: "Committed", document, response: Option.none() },
        evidence: "test"
      })
      return document
    }
  )

  childFrame = "child-frame" as Target.NavigableId
  yield* sink({ _tag: "FrameAdded", frame: childFrame, parent: page.id, page: page.id })
  childDocument = yield* commit(childFrame, Option.none())

  const replace = Effect.fnUntraced(function*(navigable: Target.NavigableId) {
    return yield* commit(navigable, Option.some(yield* current(navigable)))
  })
  const close = adapter.closePage(page.id, { runBeforeUnload: false }).pipe(Effect.orDie)
  const addRealm = Effect.fnUntraced(function*(navigable: Target.NavigableId) {
    yield* sink({
      _tag: "RealmAdded",
      realm: "added" as Target.RealmId,
      origin: "null",
      kind: { _tag: "Window", navigable, document: yield* current(navigable), world: { _tag: "Main" } }
    })
  })
  /** A navigation that ends keeping the document, as a download's. */
  const download = Effect.gen(function*() {
    const navigation = ids.navigation()
    yield* sink({
      _tag: "NavigationStarted",
      navigation,
      navigable: page.id,
      url: "https://example.test/file" as never,
      initiatedAs: "crossDocument",
      sameDocument: false
    })
    yield* sink({
      _tag: "NavigationEnded",
      navigation,
      outcome: { _tag: "Download", download: Option.none() },
      evidence: "test"
    })
  })
  state.calls = 0
  return { sink, state, page, entry, runtime, childFrame, current, replace, close, addRealm, download, context }
})

const capabilities = () =>
  new Browser.CapabilitySet({
    entries: Fake.capabilities.map((entry) =>
      entry.name === "isolatedWorlds" ? { ...entry, status: "supported", limitations: [] } : entry
    )
  })

type Harness = Effect.Success<ReturnType<typeof harness>>

interface Loop {
  readonly name: string
  /** The frame whose document the loop follows. */
  readonly frame: (h: Harness) => Target.NavigableId
  readonly run: (h: Harness) => Effect.Effect<unknown, unknown, Scope.Scope>
}

const loops: ReadonlyArray<Loop> = [
  {
    name: "a locator",
    frame: (h) => h.page.id,
    run: (h) => h.page.locator("#a").evaluateAll((elements) => elements.length)
  },
  { name: "page.evaluate", frame: (h) => h.page.id, run: (h) => h.page.evaluate(() => 0) },
  {
    name: "insertText",
    frame: (h) => h.page.id,
    run: (h) =>
      Operation.record.pipe(
        Effect.flatMap((record) => Runtime.insertText(h.runtime, h.entry, "new", false, record.id)),
        Operation.named("test.insert")
      )
  },
  {
    name: "frame.evaluate",
    frame: (h) => h.childFrame,
    run: (h) => Effect.flatMap(h.page.frameById(h.childFrame), (frame) => frame.evaluate(() => 0))
  },
  {
    name: "a locator in an iframe",
    frame: (h) => h.childFrame,
    run: (h) => h.page.frame(h.page.locator("iframe")).locator("#a").evaluateAll((elements) => elements.length)
  }
]

const test = <E>(name: string, body: (h: Harness) => Effect.Effect<void, E, Scope.Scope>) =>
  it.live(name, () =>
    Effect.gen(function*() {
      const h = yield* harness()
      yield* body(h).pipe(Effect.provide(h.context))
    }).pipe(Effect.scoped))

const run = (loop: Loop, h: Harness) => loop.run(h).pipe(Deadline.within("400 millis"), Effect.result)

const failureOf = (result: { readonly _tag: string; readonly failure?: unknown }) => {
  assert.strictEqual(result._tag, "Failure")
  return result.failure as any
}

const assertBounded = (h: Harness, result: any) => {
  const failure = failureOf(result)
  assert.isAtMost(h.state.calls, 8, "the adapter was asked again with nothing changed")
  assert.isTrue(Deadline.isTimeout(failure) || failure._tag === "Deadline", String(failure))
  const hint = failure._tag === "Deadline" ? failure.hint : Option.getOrUndefined(failure.hint)
  assert.match(String(hint), /reported the document gone, and nothing replaced it/)
}

/** Reports gone the followed document that is current now, and no later one. */
const goneNow = Effect.fnUntraced(function*(h: Harness, loop: Loop) {
  const stale = yield* h.current(loop.frame(h))
  h.state.reported = (document) => document === stale ? "document" : undefined
})

for (const loop of loops) {
  test(`${loop.name} waits while its current document is reported gone`, (h) =>
    Effect.gen(function*() {
      yield* goneNow(h, loop)
      assertBounded(h, yield* run(loop, h))
    }))

  test(`${loop.name} goes to a document committed while it waits`, (h) =>
    Effect.gen(function*() {
      yield* goneNow(h, loop)
      yield* h.replace(loop.frame(h)).pipe(Effect.delay("50 millis"), Effect.forkScoped)
      assert.strictEqual((yield* run(loop, h))._tag, "Success")
      assert.isAtMost(h.state.calls, 12)
    }))

  test(`${loop.name} goes to a document committed during the call that reports it gone`, (h) =>
    Effect.gen(function*() {
      const stale = yield* h.current(loop.frame(h))
      let committed = false
      const replace = h.replace(loop.frame(h))
      const context = yield* Effect.context<never>()
      h.state.reported = (document) => {
        if (document !== stale) return undefined
        if (!committed) {
          committed = true
          Effect.runForkWith(context)(replace)
        }
        return "document"
      }
      assert.strictEqual((yield* run(loop, h))._tag, "Success")
    }))

  test(`${loop.name} fails with TargetGone when the page closes while it waits`, (h) =>
    Effect.gen(function*() {
      yield* goneNow(h, loop)
      yield* h.close.pipe(Effect.delay("50 millis"), Effect.forkScoped)
      const failure = failureOf(yield* run(loop, h))
      const error = failure._tag === "Gone" ? failure.error : failure
      assert.strictEqual(error._tag, "TargetGone")
      if (loop.name === "frame.evaluate") {
        assert.deepStrictEqual(error.target, { _tag: "Frame", id: h.childFrame })
        assert.deepStrictEqual(error.reason, new Target.PageClosed({ by: "command" }))
      }
    }))
}

test("a realm added to the document reported gone wakes the wait", (h) =>
  Effect.gen(function*() {
    let gone = true
    h.state.reported = () => gone ? "document" : undefined
    yield* Effect.andThen(Effect.sync(() => gone = false), h.addRealm(h.page.id)).pipe(
      Effect.delay("50 millis"),
      Effect.forkScoped
    )
    assert.strictEqual((yield* run(loops[0]!, h))._tag, "Success")
  }))

test("a navigation that ends keeping the document wakes the wait", (h) =>
  Effect.gen(function*() {
    let gone = true
    h.state.reported = () => gone ? "document" : undefined
    yield* Effect.andThen(Effect.sync(() => gone = false), h.download).pipe(
      Effect.delay("50 millis"),
      Effect.forkScoped
    )
    assert.strictEqual((yield* run(loops[0]!, h))._tag, "Success")
  }))

// An insertion that was sent is never sent again, so only a read waits on its realm
test("a locator waits while the same realm is reported gone again", (h) =>
  Effect.gen(function*() {
    h.state.reported = () => "sameRealm"
    h.state.realm = "one"
    assertBounded(h, yield* run(loops[0]!, h))
  }))

test("a locator goes again at once for a realm reported gone the first time", (h) =>
  Effect.gen(function*() {
    let round = 0
    h.state.reported = () => {
      if (round >= 3) return undefined
      h.state.realm = `realm-${++round}`
      return "sameRealm"
    }
    assert.strictEqual((yield* run(loops[0]!, h))._tag, "Success")
  }))

test("a locator waits while the iframe's content frame is reported gone", (h) =>
  Effect.gen(function*() {
    h.state.contentFrameGone = true
    assertBounded(h, yield* run(loops[4]!, h))
  }))

test("a realm added before the adapter returns Gone is already a change", (h) =>
  Effect.gen(function*() {
    h.state.reported = () => "document"
    h.state.beforeGone = Effect.andThen(
      h.addRealm(h.page.id),
      Effect.sync(() => {
        h.state.reported = () => undefined
      })
    )
    assert.strictEqual((yield* run(loops[0]!, h))._tag, "Success")
    assert.strictEqual(h.state.calls, 5)
  }))

test("insertText follows focus again after the child gains a realm during lookup", (h) =>
  Effect.gen(function*() {
    h.state.focusChild = true
    const child = yield* h.current(h.childFrame)
    h.state.reported = (document) => document === child ? "document" : undefined
    let refused = false
    h.state.beforeGone = Effect.andThen(
      h.addRealm(h.childFrame),
      Effect.sync(() => {
        refused = true
        h.state.reported = () => undefined
      })
    )
    assert.strictEqual(yield* loops[2]!.run(h).pipe(Deadline.within("400 millis")), "inserted")
    assert.isTrue(refused)
  }))

test("an undecided dialog ends the wait for a replacement document", (h) =>
  Effect.gen(function*() {
    const loop = loops[1]!
    yield* goneNow(h, loop)
    const prompt = h.sink({
      _tag: "ObligationOpened",
      obligation: "ob-1" as Adapter.ObligationId,
      subject: {
        _tag: "Prompt",
        page: h.page.id,
        prompt: "prompt-1" as Dialog.PromptId,
        kind: "beforeunload",
        message: "Leave?",
        defaultValue: ""
      }
    })
    const scope = yield* Effect.scope
    h.state.beforeGone = prompt.pipe(Effect.delay("30 millis"), Effect.forkIn(scope), Effect.asVoid)
    const error = failureOf(yield* run(loop, h))
    assert.strictEqual(error._tag, "PageError")
    assert.strictEqual(error.reason._tag, "PromptBlocking")
    assert.strictEqual(h.state.calls, 1)
  }))
