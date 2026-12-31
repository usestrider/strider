/** Runtime validation for JavaScript callers that bypass Locator's TypeScript contract. */
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Deadline,
  type Dialog,
  FileInput,
  type FilePath,
  Locator,
  type Page,
  type PageNavigation,
  Reason,
  Target,
  type Url,
  UserContext
} from "@usestrider/browser"
import * as Cache from "effect/Cache"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as ClaimHooks from "../src/internal/claimHooks.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import { LocatorImpl } from "../src/internal/locator.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Runtime from "../src/internal/runtime.ts"

it.effect("runtime never reroutes an applying engine round after its realm ends", () =>
  Effect.gen(function*() {
    let calls = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("action-realm" as Target.RealmId),
        evaluate: Effect.fnUntraced(function*(_realm, call) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          calls++
          if (calls === 1) {
            return yield* Effect.fail(
              new Adapter.AdapterError({
                reason: {
                  _tag: "Gone",
                  target: { _tag: "Realm", id: "action-realm" as Target.RealmId },
                  reason: new Target.RealmDestroyed({})
                }
              })
            )
          }
          return {
            _tag: "Value",
            value: { type: "string", value: JSON.stringify({ _tag: "Count", count: 1 }) }
          } as const
        })
      })))
    )
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { entry, runtime } = Handles.page(page)
      const result = yield* Effect.gen(function*() {
        const record = yield* Operation.record
        return yield* Runtime.send(
          runtime,
          entry,
          {
            op: "act",
            steps: [],
            action: { _tag: "Focus" },
            apply: true,
            cap: 100,
            checks: {
              rendered: false,
              visible: false,
              enabled: false,
              editable: false,
              notInert: false,
              inViewport: false,
              stable: 0,
              receivesPointer: false
            }
          },
          record.id,
          record.budget.at
        )
      }).pipe(Operation.named("test.applyingRound"), Effect.result)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") assert.strictEqual(result.failure._tag, "Gone")
      assert.strictEqual(calls, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  }).pipe(Effect.scoped))

it.effect("runtime refuses insertion when its cached realm ends before the adapter sends it", () =>
  Effect.gen(function*() {
    let close: Effect.Effect<void, Adapter.AdapterError> = Effect.void
    let attempts = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("insertion-realm" as Target.RealmId),
        evaluate: Effect.fnUntraced(function*(_realm, call) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          attempts++
          // BiDi's realmOf refuses an ended cached realm before script.callFunction is sent.
          // The page's removal can reach the model before that refusal reaches the runtime.
          yield* close
          return yield* Effect.fail(
            new Adapter.AdapterError({
              reason: {
                _tag: "Gone",
                target: { _tag: "Realm", id: "insertion-realm" as Target.RealmId },
                reason: new Target.RealmDestroyed({})
              }
            })
          )
        })
      })))
    )
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { entry, runtime } = Handles.page(page)
      close = runtime.model.adapter.closePage(page.id, { runBeforeUnload: false }).pipe(Effect.orDie)
      const result = yield* Effect.gen(function*() {
        const record = yield* Operation.record
        return yield* Runtime.insertText(runtime, entry, "new", false, record.id)
      }).pipe(Operation.named("test.insertBeforeSend"), Effect.result)
      assert.strictEqual(attempts, 1)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") assert.strictEqual(result.failure._tag, "Gone")
    }).pipe(Effect.scoped, Effect.provide(layer))
  }).pipe(Effect.scoped))

it.effect("pressSequentially preserves a later input refusal after an earlier character succeeded", () =>
  Effect.gen(function*() {
    let attempts = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("typing-realm" as Target.RealmId),
        dispatchInput: Effect.fnUntraced(function*(page) {
          if (++attempts === 1) return
          yield* adapter.closePage(page, { runBeforeUnload: false })
          return yield* Effect.fail(
            new Adapter.AdapterError({
              reason: {
                _tag: "Gone",
                target: { _tag: "Page", id: page },
                reason: new Target.PageClosed({ by: "command" })
              }
            })
          )
        }),
        evaluate: (_realm, call) =>
          Effect.succeed({
            _tag: "Value",
            value: {
              type: "string",
              value: call.functionDeclaration === Engine.install ? "installed" : JSON.stringify({
                _tag: "Ready",
                element: "input#target",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: null,
                selected: null
              })
            }
          })
      })))
    )
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const result = yield* page.locator("#target").pressSequentially("ab").pipe(Effect.result)
      assert.strictEqual(attempts, 2)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") {
        assert.strictEqual(result.failure._tag, "TargetGone")
      }
    }).pipe(Effect.scoped, Effect.provide(layer))
  }).pipe(Effect.scoped))

it.effect("pressSequentially fails when its page closes with characters still to send", () =>
  Effect.gen(function*() {
    let attempts = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("typing-realm" as Target.RealmId),
        dispatchInput: Effect.fnUntraced(function*(page) {
          attempts++
          // The browser takes this character, whose handler closes the page
          yield* adapter.closePage(page, { runBeforeUnload: false })
        }),
        evaluate: (_realm, call) =>
          Effect.succeed({
            _tag: "Value",
            value: {
              type: "string",
              value: call.functionDeclaration === Engine.install ? "installed" : JSON.stringify({
                _tag: "Ready",
                element: "input#target",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: null,
                selected: null
              })
            }
          })
      })))
    )
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const result = yield* page.locator("#target").pressSequentially("ab", { delay: "1 second" }).pipe(Effect.result)
      assert.strictEqual(attempts, 1)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") {
        assert.strictEqual(result.failure._tag, "TargetGone")
      }
    }).pipe(Effect.scoped, Effect.provide(layer))
  }).pipe(Effect.scoped))

it.effect("pressSequentially completes when its last character closes its page", () =>
  Effect.gen(function*() {
    let attempts = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("typing-realm" as Target.RealmId),
        dispatchInput: Effect.fnUntraced(function*(page) {
          attempts++
          // The browser takes this character, whose handler closes the page
          yield* adapter.closePage(page, { runBeforeUnload: false })
        }),
        evaluate: (_realm, call) =>
          Effect.succeed({
            _tag: "Value",
            value: {
              type: "string",
              value: call.functionDeclaration === Engine.install ? "installed" : JSON.stringify({
                _tag: "Ready",
                element: "input#target",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: null,
                selected: null
              })
            }
          })
      })))
    )
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const result = yield* page.locator("#target").pressSequentially("a").pipe(Effect.result)
      assert.strictEqual(attempts, 1)
      assert.strictEqual(result._tag, "Success")
    }).pipe(Effect.scoped, Effect.provide(layer))
  }).pipe(Effect.scoped))

it.effect("clear completes when a value set directly closes its page before the call answers", () =>
  Effect.gen(function*() {
    let applied = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("clearing-realm" as Target.RealmId),
        evaluate: Effect.fnUntraced(function*(_realm, call) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          if (JSON.stringify(call.arguments).includes("\\\"apply\\\":true")) {
            applied++
            // The field's `input` handler closes the page, whose end the browser reports before the call's answer
            yield* close
            for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
          }
          return {
            _tag: "Value",
            value: {
              type: "string",
              value: JSON.stringify({
                _tag: "Ready",
                element: "input#target",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: "set",
                selected: null
              })
            }
          } as const
        })
      })))
    )
    let close: Effect.Effect<void> = Effect.void
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { runtime } = Handles.page(page)
      close = runtime.model.adapter.closePage(page.id, { runBeforeUnload: false }).pipe(Effect.orDie)
      const result = yield* page.locator("#target").clear().pipe(Effect.result)
      assert.strictEqual(applied, 1)
      assert.strictEqual((yield* page.closed)._tag, "PageClosed")
      assert.strictEqual(result._tag, "Success")
    }).pipe(Effect.scoped, Effect.provide(layer))
  }).pipe(Effect.scoped))

for (const loss of ["realm", "engine"] as const) {
  it.effect(
    loss === "realm"
      ? "runtime follows a realm lost while installing the engine, before an applying round is sent"
      : "runtime reinstalls a missing engine without claiming an action was applied",
    () =>
      Effect.gen(function*() {
        let installs = 0
        let calls = 0
        let operation: Operation.Record | undefined
        const layer = BrowserImpl.layer((sink) =>
          Fake.connect([], {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
          })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
            ...adapter,
            realm: () => Effect.succeed("action-realm" as Target.RealmId),
            evaluate: Effect.fnUntraced(function*(_realm, call) {
              if (call.functionDeclaration === Engine.install) {
                assert.deepStrictEqual(operation?.diagnostics().dispatch, { _tag: "NotSent" })
                installs++
                // The document is replaced while the engine is installed: the action round was never sent.
                if (installs === 1 && loss === "realm") {
                  return yield* Effect.fail(
                    new Adapter.AdapterError({
                      reason: {
                        _tag: "Gone",
                        target: { _tag: "Realm", id: "action-realm" as Target.RealmId },
                        reason: new Target.RealmDestroyed({})
                      }
                    })
                  )
                }
                return { _tag: "Value", value: { type: "string", value: "installed" } } as const
              }
              if (installs === 1 && loss === "engine") {
                return { _tag: "Value", value: { type: "string", value: Engine.missing } } as const
              }
              assert.deepStrictEqual(operation?.diagnostics().dispatch, { _tag: "MayHaveBeenSent" })
              calls++
              return {
                _tag: "Value",
                value: { type: "string", value: JSON.stringify({ _tag: "Count", count: 1 }) }
              } as const
            })
          })))
        )
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const { entry, runtime } = Handles.page(page)
          const result = yield* Effect.gen(function*() {
            const record = yield* Operation.record
            operation = record
            return yield* Runtime.send(
              runtime,
              entry,
              {
                op: "act",
                steps: [],
                action: { _tag: "Focus" },
                apply: true,
                cap: 100,
                checks: {
                  rendered: false,
                  visible: false,
                  enabled: false,
                  editable: false,
                  notInert: false,
                  inViewport: false,
                  stable: 0,
                  receivesPointer: false
                }
              },
              record.id,
              record.budget.at
            )
          }).pipe(Operation.named("test.applyingRoundInstall"), Effect.result)
          assert.strictEqual(result._tag, "Success")
          assert.strictEqual(installs, 2)
          assert.strictEqual(calls, 1)
        }).pipe(Effect.scoped, Effect.provide(layer))
      }).pipe(Effect.scoped)
  )
}

for (const unsent of [true, false] as const) {
  it.effect(
    unsent
      ? "retries a non-replay engine action on unsent Gone(Realm), reinstalling the engine and acknowledging dispatch"
      : "fails a non-replay engine action with TargetGone without retrying on non-unsent Gone(Realm)",
    () =>
      Effect.gen(function*() {
        let realmCalls = 0
        let installs = 0
        let calls = 0
        const installedIn: Array<Target.RealmId> = []
        const ranIn: Array<Target.RealmId> = []
        let operation: Operation.Record | undefined
        const layer = BrowserImpl.layer((sink) =>
          Fake.connect([], {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
          })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
            ...adapter,
            realm: () =>
              Effect.sync(() => {
                realmCalls++
                return (realmCalls === 1 ? "realm-1" : "realm-2") as Target.RealmId
              }),
            evaluate: Effect.fnUntraced(function*(realmId, call) {
              if (call.functionDeclaration === Engine.install) {
                assert.deepStrictEqual(operation?.diagnostics().dispatch, { _tag: "NotSent" })
                installs++
                installedIn.push(realmId)
                return { _tag: "Value", value: { type: "string", value: "installed" } } as const
              }
              const argument = call.arguments[0]
              assert(argument?._tag === "Value" && argument.value.type === "string")
              const request = JSON.parse(argument.value.value) as Engine.Request
              const ready = {
                _tag: "Value",
                value: {
                  type: "string",
                  value: JSON.stringify({
                    _tag: "Ready",
                    element: "<button id=\"target\">",
                    scrolled: false,
                    point: null,
                    draggable: false,
                    checked: null,
                    fill: null,
                    selected: null
                  })
                }
              } as const
              if (request.op === "act" && !request.apply) return ready
              assert.deepStrictEqual(operation?.diagnostics().dispatch, { _tag: "MayHaveBeenSent" })
              calls++
              ranIn.push(realmId)
              if (calls === 1) {
                const error = new Adapter.AdapterError({
                  reason: {
                    _tag: "Gone",
                    target: { _tag: "Realm", id: realmId },
                    reason: new Target.RealmDestroyed({})
                  }
                })
                return yield* Effect.fail(unsent ? Adapter.unsent(error) : error)
              }
              return ready
            })
          })))
        )
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const result = yield* Effect.gen(function*() {
            operation = yield* Operation.record
            return yield* page.locator("#target").focus()
          }).pipe(Operation.named("test.focusUnsentRetry"), Effect.result)
          if (unsent) {
            assert.strictEqual(result._tag, "Success")
            assert.strictEqual(realmCalls, 2)
            assert.strictEqual(installs, 2)
            assert.deepStrictEqual(installedIn, ["realm-1", "realm-2"])
            assert.deepStrictEqual(ranIn, ["realm-1", "realm-2"])
            assert.deepStrictEqual(operation?.diagnostics().dispatch, { _tag: "Acknowledged", result: "ok" })
          } else {
            assert.strictEqual(result._tag, "Failure")
            if (result._tag === "Failure") {
              assert.isTrue(Target.isTargetGone(result.failure))
              if (Target.isTargetGone(result.failure)) {
                assert.deepStrictEqual(result.failure.diagnostics.dispatch, { _tag: "MayHaveBeenSent" })
              }
            }
            assert.strictEqual(realmCalls, 1)
            assert.strictEqual(installs, 1)
            assert.deepStrictEqual(installedIn, ["realm-1"])
            assert.deepStrictEqual(ranIn, ["realm-1"])
          }
        }).pipe(Effect.scoped, Effect.provide(layer))
      }).pipe(Effect.scoped)
  )
}

describe("Locator.fill", () => {
  for (
    const [label, value] of [
      ["number", 123],
      ["null", null],
      ["undefined", undefined],
      ["boolean", true],
      ["object", {}],
      ["Redacted number", Redacted.make(123)]
    ] as const
  ) {
    it.effect(`rejects ${label} before consulting the backend`, () =>
      Effect.gen(function*() {
        const page = yield* Browser.newPage()
        // The test backend has no DOM: reaching it would return Unsupported.
        const error = yield* page.locator("#field").fill(value as unknown as string).pipe(Effect.flip)
        assert(Locator.isLocatorError(error))
        assert.strictEqual(error.reason._tag, "InvalidInput")
      }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
  }
})

describe("Locator.toString", () => {
  it.effect("prints the chain as written", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      assert.strictEqual(
        String(page.getByRole("button", { name: "Save" }).first),
        `Locator(page.getByRole("button", { name: "Save" }).first)`
      )
      assert.strictEqual(String(page.locator("#x").nth(2)), `Locator(page.locator("#x").nth(2))`)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

describe("Locator.description", () => {
  it.effect("is None without a label, and the label describe gave", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const button = page.getByRole("button")
      assert.isTrue(Option.isNone(button.description))
      assert.deepStrictEqual(button.describe("the save button").description, Option.some("the save button"))
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("holds the last label when describe is called twice", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const button = page.locator("#save").describe("first").describe("second")
      assert.deepStrictEqual(button.description, Option.some("second"))
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("is None on a locator derived from a described one", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const list = page.locator("ul").describe("the list")
      const derived = [
        list.nth(1),
        list.first,
        list.last,
        list.filter({ hasText: "x" }),
        list.locator("li"),
        list.getByRole("listitem"),
        list.and(page.locator("ol")),
        list.or(page.locator("ol"))
      ]
      for (const each of derived) assert.isTrue(Option.isNone(each.description), String(each))
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("reads the same on a readonly locator", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const readonly: Locator.ReadonlyLocator = page.locator("#total")
      assert.isTrue(Option.isNone(readonly.description))
      const described = readonly.describe("the total")
      assert.deepStrictEqual(described.description, Option.some("the total"))
      assert.isTrue(Option.isNone(described.first.description))
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("prints the label in String(locator)", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      assert.strictEqual(String(page.locator("#x").describe("the x")), "Locator(the x)")
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

describe("Locator.locator with a locator", () => {
  it.effect("prints the other locator as the chain that runs inside each match", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      assert.strictEqual(
        String(page.locator("div").locator(page.locator("input"))),
        `Locator(page.locator("div").locator(page.locator("input")))`
      )
      assert.strictEqual(
        String(page.getByRole("cell").nth(1).within(page.getByRole("row"))),
        `Locator(page.getByRole("row").locator(page.getByRole("cell").nth(1)))`
      )
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("drops the frame the other locator shares with this one, and reads a page locator inside the frame", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const frame = page.frame(page.locator("iframe"))
      assert.strictEqual(
        String(frame.locator("div").locator(frame.locator("input"))),
        `Locator(page.frame(page.locator("iframe")).locator("div").locator(page.locator("input")))`
      )
      assert.strictEqual(
        String(frame.locator(frame.locator("input"))),
        `Locator(page.frame(page.locator("iframe")).locator("input"))`
      )
      assert.strictEqual(
        String(frame.locator(page.locator("div")).locator("input")),
        `Locator(page.frame(page.locator("iframe")).locator("div").locator("input"))`
      )
      assert.strictEqual(
        String(frame.getByRole("cell").within(frame.getByRole("row"))),
        `Locator(page.frame(page.locator("iframe")).getByRole("row").locator(page.getByRole("cell")))`
      )
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("reads the other locator in a search across frames", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const other = yield* Browser.newPage()
      assert.strictEqual(
        String(page.anyFrame.locator(page.getByRole("button"))),
        `Locator(page.anyFrame.getByRole("button"))`
      )
      assert.strictEqual(
        String(page.anyFrame.locator(page.anyFrame.locator("#pay"))),
        `Locator(page.anyFrame.locator("#pay"))`
      )
      assert.throws(() => page.anyFrame.locator(other.locator("input")), /another page/)
      assert.throws(() => page.anyFrame.locator(page.frame(page.locator("iframe")).locator("x")), /another frame/)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("refuses a locator from another page or another frame as a defect", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const other = yield* Browser.newPage()
      const frame = page.frame(page.locator("iframe"))
      assert.throws(() => page.locator("div").locator(other.locator("input")), /another page/)
      assert.throws(() => page.locator("input").within(other.locator("div")), /another page/)
      assert.throws(() => frame.locator(other.locator("input")), /another page/)
      assert.throws(() => page.locator("div").locator(frame.locator("input")), /another frame/)
      assert.throws(
        () => frame.locator("div").locator(page.frame(page.locator("#b")).locator("input")),
        /another frame/
      )
      assert.throws(() => frame.locator(page.frame(page.locator("#b")).locator("input")), /another frame/)
      assert.throws(() => frame.locator("input").within(page.locator("div")), /another frame/)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("names the page it was built from, the same object", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      assert.strictEqual(page.locator("div").page, page)
      assert.strictEqual(page.getByRole("button").first.page, page)
      assert.strictEqual(page.frame(page.locator("iframe")).locator("input").page, page)
      assert.strictEqual(page.anyFrame.locator("input").page, page)
      assert.strictEqual(page.locator("input").within(page.locator("div")).page, page)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

it.effect("normalize exposes an unnameable element as LocatorError with WrongElement", () =>
  Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const { entry, runtime } = Handles.page(page)
    const document = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
    const sent = vi.spyOn(Runtime, "sendRouted").mockReturnValue(Effect.succeed({
      routed: { document, hops: [] },
      response: {
        _tag: "Final",
        final: { _tag: "WrongElement", expected: "an element a query can find", element: "div" }
      }
    }))
    yield* Effect.addFinalizer(() => Effect.sync(() => sent.mockRestore()))
    const error = yield* Effect.flip(page.locator("div").normalize)
    assert(Locator.isLocatorError(error))
    assert.strictEqual(error.operation, "Locator.normalize")
    assert.strictEqual(error.reason._tag, "WrongElement")
    if (error.reason._tag === "WrongElement") {
      assert.strictEqual(error.reason.expected, "an element a query can find")
      assert.strictEqual(error.reason.element, "div")
    }
  }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

describe("Locator.selectText", () => {
  it.effect("uses the owned action path and reports the backend's typed refusal", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.locator("#field").selectText().pipe(Effect.flip)
      assert(Locator.isLocatorError(error))
      assert.strictEqual(error.reason._tag, "Unsupported")
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

describe("Locator.pressSequentially", () => {
  for (
    const [label, value] of [
      ["number", 123],
      ["null", null],
      ["undefined", undefined],
      ["boolean", true],
      ["object", {}],
      ["array", ["private-caller-value"]],
      ["Redacted number", Redacted.make(123)],
      ["Redacted null", Redacted.make(null)],
      ["Redacted object", Redacted.make({ secret: "private-caller-value" })],
      ["Redacted array", Redacted.make(["private-caller-value"])]
    ] as const
  ) {
    it.effect(`rejects ${label} before consulting the backend`, () =>
      Effect.gen(function*() {
        const page = yield* Browser.newPage()
        // Suspend also captures a synchronous caller-type exception as a defect.
        const result = yield* Effect.suspend(() => page.locator("#field").pressSequentially(value as unknown as string))
          .pipe(Effect.exit)
        const error = result._tag === "Failure" ? Cause.findErrorOption(result.cause) : Option.none()
        assert(Option.isSome(error) && Locator.isLocatorError(error.value))
        assert.strictEqual(error.value.reason._tag, "InvalidInput")
        assert.notInclude(JSON.stringify(error.value), "private-caller-value")
      }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
  }
})

/** Real routing, engine installation cache and deadlines, with gated page execution. */
describe("Locator.check refusal deadlines", () => {
  for (const boundary of ["timely", "installation", "reply"] as const) {
    it.effect(
      boundary === "timely"
        ? "returns timely WrongElement without input"
        : boundary === "installation"
        ? "times out during installation without a Checked read or input"
        : "preserves Timeout after a late Checked refusal without input",
      () =>
        Effect.gen(function*() {
          const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
          const installing = yield* Deferred.make<void>()
          const installed = yield* Deferred.make<void>()
          const reading = yield* Deferred.make<void>()
          const reply = yield* Deferred.make<void>()
          const installationFinished = yield* Deferred.make<void>()
          const responseFiber = yield* Deferred.make<Fiber.Fiber<Adapter.RemoteResult>>()
          const scope = yield* Scope.Scope
          let installsFinished = 0
          let reads = 0
          let inputs = 0
          const layer = BrowserImpl.layer((sink) =>
            Fake.connect([], {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
            })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
              ...adapter,
              realm: () => Effect.succeed("checked-realm" as Target.RealmId),
              dispatchInput: () =>
                Effect.sync(() => {
                  inputs++
                }),
              evaluate: Effect.fnUntraced(function*(_realm, call) {
                if (call.functionDeclaration === Engine.install) {
                  yield* Deferred.succeed(installing, undefined)
                  yield* Deferred.await(installed)
                  installsFinished++
                  yield* Deferred.succeed(installationFinished, undefined)
                  return { _tag: "Value", value: { type: "string", value: "installed" } } as const
                }
                const argument = call.arguments[0]
                assert(argument?._tag === "Value" && argument.value.type === "string")
                const request = JSON.parse(argument.value.value) as Engine.Request
                assert(request.op === "read" && request.read._tag === "Checked")
                reads++
                yield* Deferred.succeed(reading, undefined)
                // Model a browser response that still arrives after its caller's deadline.
                const fiber = yield* Effect.gen(function*() {
                  yield* Deferred.await(reply)
                  return {
                    _tag: "Value",
                    value: {
                      type: "string",
                      value: JSON.stringify({
                        _tag: "Final",
                        final: {
                          _tag: "WrongElement",
                          expected: "a checkbox, a radio, or an ARIA checkable",
                          element: "<option>"
                        }
                      })
                    }
                  } as const
                }).pipe(Effect.forkDetach)
                yield* Scope.addFinalizer(scope, Fiber.interrupt(fiber))
                yield* Deferred.succeed(responseFiber, fiber)
                return yield* Fiber.join(fiber)
              })
            })))
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const pending = yield* page.locator("#target").check().pipe(
              Deadline.within("1 second"),
              Effect.flip,
              Effect.forkChild
            )
            yield* Deferred.await(installing)
            // Keep a cache observer waiting independently of the action's deadline.
            // Cache cancels a pending installation when its last waiter leaves.
            const { entry, runtime } = Handles.page(page)
            const document = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
            const installation = yield* Cache.get(runtime.engineRealms, document).pipe(Effect.forkChild)
            yield* Effect.yieldNow
            if (boundary !== "installation") {
              yield* Deferred.succeed(installed, undefined)
              yield* Deferred.await(reading)
            }
            if (boundary === "timely") {
              yield* TestClock.adjust("500 millis")
              yield* Deferred.succeed(reply, undefined)
            } else {
              yield* TestClock.adjust("1 second")
            }
            const error = yield* Fiber.join(pending)
            if (boundary === "timely") {
              assert(Locator.isLocatorError(error))
              assert.strictEqual(error.reason._tag, "WrongElement")
            } else {
              assert(Deadline.isTimeout(error), String(error))
              assert.strictEqual(error.operation, "Locator.check")
              assert.strictEqual(error.phase, "resolving")
              assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "NotSent" })
              if (boundary === "installation") {
                assert.strictEqual(reads, 0)
                yield* Deferred.succeed(installed, undefined)
                yield* Deferred.await(installationFinished)
                // Await the shared cache lookup, including the installation's continuation.
                assert.strictEqual(yield* Fiber.join(installation), "checked-realm")
                assert.strictEqual(installsFinished, 1)
              } else {
                yield* Deferred.succeed(reply, undefined)
                yield* Fiber.join(yield* Deferred.await(responseFiber))
                assert.strictEqual(yield* Fiber.join(pending), error)
              }
            }
            if (boundary === "timely") {
              yield* Fiber.join(yield* Deferred.await(responseFiber))
            }
            assert.strictEqual(reads, boundary === "installation" ? 0 : 1)
            assert.strictEqual(inputs, 0)
          })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
        }).pipe(Effect.scoped)
    )
  }
})

describe("checked-action Disabled deadline evidence", () => {
  for (const action of ["check", "uncheck"] as const) {
    for (const observed of [true, false, "immediate"] as const) {
      it.effect(`${action} ${observed === "immediate" ? "samples Disabled before waiting" : observed ? "retains observed Disabled" : "does not invent history for a late Disabled reply"} at its deadline`, () =>
        Effect.gen(function*() {
          const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
          const waiting = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const responseFiber = yield* Deferred.make<Fiber.Fiber<Adapter.RemoteResult>>()
          const scope = yield* Scope.Scope
          let rounds = 0
          let inputs = 0
          const disabled: Engine.Response = {
            _tag: "NotReady",
            reason: { _tag: "Disabled" },
            history: [{ _tag: "Disabled" }],
            scrolled: false,
            checked: true
          }
          const remote = (response: Engine.Response): Adapter.RemoteResult => ({
            _tag: "Value",
            value: { type: "string", value: JSON.stringify(response) }
          })
          const layer = BrowserImpl.layer((sink) =>
            Fake.connect([], {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
            })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
              ...adapter,
              realm: () => Effect.succeed("checked-deadline-realm" as Target.RealmId),
              dispatchInput: () =>
                Effect.sync(() => {
                  inputs++
                }),
              evaluate: Effect.fnUntraced(function*(_realm, call) {
                if (call.functionDeclaration === Engine.install) {
                  return { _tag: "Value", value: { type: "string", value: "installed" } } as const
                }
                const argument = call.arguments[0]
                assert(argument?._tag === "Value" && argument.value.type === "string")
                const request = JSON.parse(argument.value.value) as Engine.Request
                if (request.op === "read") {
                  assert(request.read._tag === "Checked")
                  assert.strictEqual(request.read.followLabel, true)
                  assert.strictEqual(request.read.uncheck, action === "uncheck")
                  return remote({ _tag: "Read", value: action === "uncheck" })
                }
                assert(request.op === "act" && request.action._tag === "Point")
                assert.strictEqual(request.action.checked, true)
                assert.strictEqual(request.checks.enabled, true)
                rounds++
                if (observed && rounds === 1 && (observed !== "immediate" || request.sample === true)) {
                  return remote(disabled)
                }
                // The second request proves L1 already consumed the first Disabled reply.
                // Otherwise this is the first reply, which the browser delivers only after expiry.
                const late = yield* Deferred.await(release).pipe(
                  Effect.as(remote(disabled)),
                  Effect.forkDetach
                )
                yield* Scope.addFinalizer(scope, Fiber.interrupt(late))
                yield* Deferred.succeed(responseFiber, late)
                yield* Deferred.succeed(waiting, undefined)
                return yield* Fiber.join(late)
              })
            })))
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const running = yield* page.locator("#label")[action]().pipe(
              Deadline.within("200 millis"),
              Effect.flip,
              Effect.forkChild
            )
            yield* Deferred.await(waiting)
            yield* TestClock.adjust("200 millis")
            const error = yield* Fiber.join(running)
            assert(Deadline.isTimeout(error), String(error))
            assert.strictEqual(error.operation, `Locator.${action}`)
            assert.strictEqual(error.diagnostics.dispatch._tag, "NotSent")
            if (observed) {
              assert(error.history.some((entry) => (entry.value as { _tag: string })._tag === "Disabled"))
              assert(Option.isSome(error.last))
              assert.deepStrictEqual(error.last.value.value, { _tag: "Disabled" })
            } else {
              assert.deepStrictEqual(error.history, [])
              assert(Option.isNone(error.last))
            }
            assert.strictEqual(inputs, 0)
            const history = [...error.history]
            yield* Deferred.succeed(release, undefined)
            const reply = yield* Fiber.join(yield* Deferred.await(responseFiber))
            assert.deepStrictEqual(reply, remote(disabled))
            // A late page observation cannot retroactively change the error already returned.
            assert.strictEqual(yield* Fiber.join(running), error)
            assert.deepStrictEqual(error.history, history)
            assert.strictEqual(error.diagnostics.dispatch._tag, "NotSent")
            assert.strictEqual(inputs, 0)
          })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
        }).pipe(Effect.scoped))
    }
  }
})

describe("Locator.boundingBox", () => {
  for (const mode of ["success", "refusal", "deadline", "installation deadline", "document handoff"] as const) {
    it.effect(
      mode === "installation deadline"
        ? "ends a read at its deadline during node installation"
        : mode === "document handoff" ?
        "resolves a document handoff before reading geometry"
        : `releases the temporary node after geometry ${mode}`,
      () =>
        Effect.gen(function*() {
          const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
          const reading = yield* Deferred.make<void>()
          const finishInstallation = yield* Deferred.make<void>()
          let document!: Target.DocumentId
          const released: Array<string> = []
          let inputs = 0
          let queries = 0
          const layer = BrowserImpl.layer((sink) =>
            Fake.connect([], {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
            })(sink).pipe(
              Effect.map((adapter): Adapter.AdapterConnection => ({
                ...adapter,
                realm: (id) =>
                  Effect.sync(() => {
                    document = id
                    return "geometry-realm" as Target.RealmId
                  }),
                evaluate: (_realm, call) =>
                  mode === "installation deadline" && call.functionDeclaration === Engine.install
                    ? Deferred.succeed(reading, undefined).pipe(
                      Effect.andThen(Deferred.await(finishInstallation)),
                      Effect.as({ _tag: "Value", value: { type: "string", value: "installed" } } as const)
                    )
                    : Effect.succeed(
                      call.functionDeclaration === Engine.install
                        ? { _tag: "Value", value: { type: "string", value: "installed" } }
                        : {
                          _tag: "Value",
                          value: {
                            type: "node",
                            node: mode === "document handoff" && queries++ === 0
                              ? { document: "during-commit" as Target.DocumentId, binding: "handoff-box" }
                              : { document, binding: "temporary-box" }
                          }
                        }
                    ),
                geometry: (node) =>
                  mode === "deadline" ?
                    Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)) :
                    mode === "refusal" ?
                    Effect.fail(
                      new Adapter.AdapterError({
                        reason: {
                          _tag: "Unsupported",
                          capability: "Locator.boundingBox",
                          hint: "native geometry refused"
                        }
                      })
                    )
                    : Effect.succeed({
                      document: node.document,
                      data: {
                        quads: [[{ x: 1, y: 2 }, { x: 4, y: 2 }, { x: 4, y: 6 }, { x: 1, y: 6 }]],
                        matrix: null,
                        width: 3,
                        height: 4,
                        contentX: 0,
                        contentY: 0,
                        pixelRatio: 1,
                        hint: null
                      }
                    }),
                releaseNodes: (nodes) =>
                  Effect.sync(() => {
                    released.push(...nodes.map((node) => node.binding))
                  }),
                dispatchInput: () =>
                  Effect.sync(() => {
                    inputs++
                  })
              }))
            )
          )
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            if (mode === "deadline" || mode === "installation deadline") {
              const pending = yield* page.locator("#box").boundingBox.pipe(
                Deadline.within("1 second"),
                Effect.flip,
                Effect.forkChild
              )
              yield* Deferred.await(reading)
              yield* TestClock.adjust("1 second")
              const settled = pending.pollUnsafe()
              yield* Deferred.succeed(finishInstallation, undefined)
              const error = yield* Fiber.join(pending)
              assert.isDefined(settled, "the pending browser read must not mask the operation deadline")
              assert(Deadline.isTimeout(error))
              assert.strictEqual(error.phase, "resolving")
              assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "NotSent" })
            } else if (mode === "refusal") {
              const error = yield* page.locator("#box").boundingBox.pipe(Effect.flip)
              assert(Locator.isLocatorError(error))
              assert.strictEqual(error.reason._tag, "Unsupported")
            } else {
              assert.deepStrictEqual(
                yield* page.locator("#box").boundingBox,
                Option.some({ x: 1, y: 2, width: 3, height: 4 })
              )
            }
            if (mode === "document handoff") {
              assert.sameMembers(released, ["handoff-box"])
              assert.strictEqual(queries, 1, "the bound node's document is used without looking again")
            } else assert.deepStrictEqual(released, mode === "installation deadline" ? [] : ["temporary-box"])
            assert.strictEqual(inputs, 0)
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
        }).pipe(Effect.scoped)
    )
  }

  it.effect("reports backend refusal through the readonly read error contract", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.locator("#box").boundingBox.pipe(Effect.flip)
      assert(Locator.isLocatorError(error))
      assert.strictEqual(error.operation, "Locator.boundingBox")
      assert.strictEqual(error.reason._tag, "Unsupported")
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})
describe("Locator.dispatchEvent", () => {
  it.effect("preserves a typed refusal when the backend cannot evaluate", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.locator("#target").dispatchEvent("change").pipe(Effect.flip)
      assert(Locator.isLocatorError(error))
      assert.strictEqual(error.reason._tag, "Unsupported")
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

it.effect("dispatchEvent preserves uncertain dispatch and never retries a call whose response is lost", () =>
  Effect.gen(function*() {
    const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
    const lookedUp = yield* Deferred.make<void>()
    const dispatched = yield* Deferred.make<void>()
    let calls = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("dispatch-realm" as Target.RealmId),
        evaluate: Effect.fnUntraced(function*() {
          calls++
          yield* Deferred.succeed(dispatched, undefined)
          return yield* Effect.never
        })
      })))
    )
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { entry, runtime } = Handles.page(page)
      const document = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
      const routed = { document, hops: [] }
      let lookups = 0
      const element = vi.spyOn(Runtime, "elementOrNavigating").mockImplementation(() =>
        Effect.gen(function*() {
          lookups++
          if (lookups === 1) {
            yield* Deferred.succeed(lookedUp, undefined)
            return { _tag: "Response", response: { _tag: "NoMatch" }, routed } as const
          }
          return { _tag: "Found", routed, node: { document, binding: "target" } } as const
        })
      )
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          element.mockRestore()
        })
      )
      const expired = yield* page.locator("#target").dispatchEvent("change").pipe(
        Deadline.within("0 millis"),
        Effect.flip
      )
      assert(Deadline.isTimeout(expired))
      assert.strictEqual(expired.phase, "resolving")
      assert.deepStrictEqual(expired.diagnostics.dispatch, { _tag: "NotSent" })
      assert.strictEqual(lookups, 0)
      assert.strictEqual(calls, 0)
      const running = yield* page.locator("#target").dispatchEvent("change").pipe(
        Deadline.within("1 second"),
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(lookedUp)
      assert.strictEqual(calls, 0)
      yield* TestClock.adjust("50 millis")
      yield* Deferred.await(dispatched)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(running)
      assert(Deadline.isTimeout(error), String(error))
      assert.strictEqual(error.operation, "Locator.dispatchEvent")
      assert.strictEqual(error.phase, "dispatchedUnconfirmed")
      assert.strictEqual(error.diagnostics.dispatch._tag, "MayHaveBeenSent")
      assert.strictEqual(calls, 1)
      assert.strictEqual(lookups, 2)
    })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
  }).pipe(Effect.scoped))

it.effect("dispatchEvent rejects a released ownership grant before reaching the backend", () =>
  Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const original = page.locator("#target") as LocatorImpl
    const locator = new LocatorImpl(
      {
        ...original.owner,
        grant: Option.some({
          level: "control",
          target: { _tag: "Page", id: original.owner.page.id },
          released: () => true,
          onRelease: () => Effect.void
        })
      },
      original.steps,
      Option.none()
    )
    const error = yield* locator.dispatchEvent("change").pipe(Effect.flip)
    assert(Target.isTargetGone(error))
    assert.strictEqual(error.reason._tag, "AccessReleased")
  }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

it.effect("dispatchEvent uses the bound node's document when a frame commits during resolution", () =>
  Effect.gen(function*() {
    let current: Target.DocumentId | undefined
    let calls = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: (document) =>
          Effect.sync(() => {
            assert.strictEqual(document, current, "The node binding identifies the document that returned the node")
            return "committed-frame" as Target.RealmId
          }),
        evaluate: () =>
          Effect.sync(() => {
            calls++
            return { _tag: "Value", value: { type: "string", value: "sent" } } as const
          })
      })))
    )
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { entry, runtime } = Handles.page(page)
      current = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
      const element = vi.spyOn(Runtime, "elementOrNavigating").mockReturnValue(Effect.succeed({
        _tag: "Found",
        node: { document: current, binding: "target" },
        routed: { document: "previous-frame-document" as Target.DocumentId, hops: [] }
      }))
      yield* Effect.addFinalizer(() => Effect.sync(() => element.mockRestore()))
      yield* page.locator("#target").dispatchEvent("change")
      assert.strictEqual(calls, 1)
    })).pipe(Effect.provide(layer))
  }).pipe(Effect.scoped))

describe("Locator.blur", () => {
  it.effect("reports uncertain dispatch when the native blur reply misses the deadline", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      const applying = yield* Deferred.make<void>()
      let inputs = 0
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          realm: () => Effect.succeed("blur-realm" as Target.RealmId),
          dispatchInput: () =>
            Effect.sync(() => {
              inputs++
            }),
          evaluate: Effect.fnUntraced(function*(_realm, call) {
            if (call.functionDeclaration === Engine.install) {
              return { _tag: "Value", value: { type: "string", value: "installed" } } as const
            }
            const argument = call.arguments[0]
            assert(argument?._tag === "Value" && argument.value.type === "string")
            const request = JSON.parse(argument.value.value) as Engine.Request
            assert(request.op === "act" && request.action._tag === "Blur")
            assert(Object.values(request.checks).every((value) => value === false || value === 0))
            if (request.apply) {
              yield* Deferred.succeed(applying, undefined)
              return yield* Effect.never
            }
            return {
              _tag: "Value",
              value: {
                type: "string",
                value: JSON.stringify({
                  _tag: "Ready",
                  element: "<input>",
                  scrolled: false,
                  point: null,
                  draggable: false,
                  checked: null,
                  fill: null,
                  selected: null
                })
              }
            } as const
          })
        })))
      )
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const pending = yield* page.locator("#field").blur().pipe(
          Deadline.within("1 second"),
          Effect.flip,
          Effect.forkChild
        )
        yield* Deferred.await(applying)
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(pending)
        assert(Deadline.isTimeout(error))
        assert.strictEqual(error.operation, "Locator.blur")
        assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "MayHaveBeenSent" })
        assert.strictEqual(inputs, 0)
      })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    }).pipe(Effect.scoped))

  it.effect("rejects a released control grant before consulting the backend", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const target = page.locator("#field") as LocatorImpl
      const owned = new LocatorImpl({
        ...target.owner,
        grant: Option.some({
          level: "control",
          target: { _tag: "Page", id: target.owner.page.id },
          released: () => true,
          onRelease: () => Effect.void
        })
      }, target.steps)
      const error = yield* owned.blur().pipe(Effect.flip)
      assert(Target.isTargetGone(error))
      assert.strictEqual(error.reason._tag, "AccessReleased")
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("uses the owned action path and preserves backend refusal", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.locator("#field").blur().pipe(Effect.flip)
      assert(Locator.isLocatorError(error))
      assert.strictEqual(error.reason._tag, "Unsupported")
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

describe("Locator.evaluateAll", () => {
  it.effect("preserves a typed backend refusal", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const error = yield* page.locator("p").evaluateAll((elements: ReadonlyArray<unknown>) => elements.length).pipe(
        Effect.flip
      )
      assert(Locator.isLocatorError(error))
      assert.strictEqual(error.reason._tag, "Unsupported")
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

it.effect("evaluateAll rejects a released ownership grant before reaching the backend", () =>
  Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const original = page.locator("#target") as LocatorImpl
    const locator = new LocatorImpl(
      {
        ...original.owner,
        grant: Option.some({
          level: "control",
          target: { _tag: "Page", id: original.owner.page.id },
          released: () => true,
          onRelease: () => Effect.void
        })
      },
      original.steps,
      Option.none()
    )
    const error = yield* locator.evaluateAll((elements: ReadonlyArray<unknown>) => elements.length).pipe(Effect.flip)
    assert(Target.isTargetGone(error))
    assert.strictEqual(error.reason._tag, "AccessReleased")
  }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

it.effect("evaluateAll preserves deadlines before and after dispatch without repeating the snapshot", () =>
  Effect.gen(function*() {
    const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
    const dispatched = yield* Deferred.make<void>()
    let calls = 0
    let snapshots = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({
          entries: Fake.capabilities.map((entry) =>
            entry.name === "isolatedWorlds" ? { ...entry, status: "supported" } : entry
          )
        })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("all-realm" as Target.RealmId),
        evaluate: Effect.fnUntraced(function*() {
          calls++
          yield* Deferred.succeed(dispatched, undefined)
          return yield* Effect.never
        })
      })))
    )
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { entry, runtime } = Handles.page(page)
      const document = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
      const expired = yield* page.locator("p").evaluateAll((elements: ReadonlyArray<unknown>) => elements.length).pipe(
        Deadline.within("0 millis"),
        Effect.flip
      )
      assert(Deadline.isTimeout(expired))
      assert.strictEqual(snapshots, 0)
      assert.strictEqual(calls, 0)
      const snapshot = vi.spyOn(Runtime, "elements").mockImplementation(() =>
        Effect.sync(() => {
          snapshots++
          return { _tag: "Found", nodes: [], routed: { document, hops: [] } } as const
        })
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => snapshot.mockRestore()))
      const running = yield* page.locator("p").evaluateAll(async () => 1).pipe(
        Deadline.within("1 second"),
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(dispatched)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(running)
      assert(Deadline.isTimeout(error))
      assert.strictEqual(error.operation, "Locator.evaluateAll")
      assert.strictEqual(error.diagnostics.dispatch._tag, "MayHaveBeenSent")
      assert.strictEqual(snapshots, 1)
      assert.strictEqual(calls, 1)
    })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
  }).pipe(Effect.scoped))
describe("Locator.isEditable", () => {
  it.effect("reads through the engine without dispatching input", () => {
    let reads = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("editable-realm" as Target.RealmId),
        dispatchInput: () => Effect.die("a read must never dispatch input"),
        evaluate: (_realm, call) =>
          Effect.sync(() => {
            if (call.functionDeclaration === Engine.install) {
              return { _tag: "Value", value: { type: "string", value: "installed" } } as const
            }
            const argument = call.arguments[0]
            assert(argument?._tag === "Value" && argument.value.type === "string")
            const request = JSON.parse(argument.value.value) as Engine.Request
            assert(request.op === "read" && request.read._tag === "Editable")
            reads++
            return {
              _tag: "Value",
              value: { type: "string", value: JSON.stringify({ _tag: "Read", value: true }) }
            } as const
          })
      })))
    )
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      assert.isTrue(yield* page.locator("#field").isEditable)
      assert.strictEqual(reads, 1)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })
})

it.effect("does not acknowledge native fill while its insertion guard is still pending", () =>
  Effect.gen(function*() {
    const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
    const guarding = yield* Deferred.make<void>()
    const cleaned = yield* Deferred.make<void>()
    let inputs = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("fill-realm" as Target.RealmId),
        dispatchInput: () =>
          Effect.sync(() => {
            inputs++
          }),
        evaluate: Effect.fnUntraced(function*(_realm, call) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          const argument = call.arguments[0]
          assert(argument?._tag === "Value" && argument.value.type === "string")
          const request = JSON.parse(argument.value.value) as Engine.Request
          if (request.op === "fillGuard") {
            yield* Deferred.succeed(guarding, undefined)
            return yield* Effect.never
          }
          if (request.op === "fillDisarm") {
            yield* Deferred.succeed(cleaned, undefined)
            return {
              _tag: "Value",
              value: {
                type: "string",
                value: JSON.stringify({
                  _tag: "FillGuard",
                  blocked: "input#other",
                  unsafe: false,
                  accepted: false
                })
              }
            } as const
          }
          assert(request.op === "act" && request.action._tag === "Fill")
          return {
            _tag: "Value",
            value: {
              type: "string",
              value: JSON.stringify({
                _tag: "Ready",
                element: "p#target",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null
              })
            }
          } as const
        })
      })))
    )
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const pending = yield* page.locator("#target").fill("new").pipe(
        Deadline.within("1 second"),
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(guarding)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(pending)
      yield* Deferred.await(cleaned)
      assert(Deadline.isTimeout(error))
      assert.strictEqual(inputs, 0)
      assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "NotSent" })
    })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
  }).pipe(Effect.scoped))

it.effect("fails a guarded fill when its guard blocked insertion and the popup closes before disarm answers", () =>
  Effect.gen(function*() {
    const disarming = yield* Deferred.make<void>()
    const answer = yield* Deferred.make<void>()
    let inserts = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        textInsertion: "beforeInputAndEditingCommand",
        realm: () => Effect.succeed("fill-realm" as Target.RealmId),
        evaluate: Effect.fnUntraced(function*(_realm, call) {
          const value = (text: string) => ({ _tag: "Value", value: { type: "string", value: text } }) as const
          if (call.functionDeclaration === Engine.install) return value("installed")
          const argument = call.arguments[0]
          assert(argument?._tag === "Value" && argument.value.type === "string")
          const request = JSON.parse(argument.value.value) as Engine.Request
          switch (request.op) {
            case "act":
              return value(JSON.stringify({
                _tag: "Ready",
                element: "p#target",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null
              }))
            case "insert":
              inserts++
              return value(JSON.stringify({ _tag: "Inserted", inserted: false, declined: true }))
            case "fillDisarm":
              yield* Deferred.succeed(disarming, undefined)
              yield* Deferred.await(answer)
              return value(
                JSON.stringify({ _tag: "FillGuard", blocked: "input#other", unsafe: false, accepted: false })
              )
            case "fillGuard":
              return value(JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false }))
            default:
              return assert.fail(request.op)
          }
        })
      })))
    )
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const fill = yield* page.locator("#target").fill("After").pipe(Effect.result, Effect.forkChild)
      yield* Deferred.await(disarming)
      yield* page.close()
      yield* page.closed
      // Let the action observe the close while the already-sent guard answer is still in flight.
      yield* Effect.yieldNow
      yield* Deferred.succeed(answer, undefined)
      const result = yield* Fiber.join(fill)
      assert.strictEqual(inserts, 1)
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") {
        assert(Target.isTargetGone(result.failure))
        assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: page.id })
      }
    })).pipe(Effect.provide(layer))
  }).pipe(Effect.scoped))

for (
  const guard of [
    { state: "let the page cancel its insertion", blocked: null, accepted: false },
    { state: "blocked its insertion", blocked: "the selection left the target", accepted: true }
  ]
) {
  it.effect(`${guard.blocked === null ? "completes" : "fails"} a guarded fill that ${guard.state} when disarm answers before its closing popup ends`, () =>
    Effect.gen(function*() {
      const disarmed = yield* Deferred.make<void>()
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          textInsertion: "beforeInputAndEditingCommand",
          realm: () => Effect.succeed("fill-realm" as Target.RealmId),
          evaluate: Effect.fnUntraced(function*(_realm, call) {
            const value = (text: string) => ({ _tag: "Value", value: { type: "string", value: text } }) as const
            if (call.functionDeclaration === Engine.install) return value("installed")
            const argument = call.arguments[0]
            assert(argument?._tag === "Value" && argument.value.type === "string")
            const request = JSON.parse(argument.value.value) as Engine.Request
            switch (request.op) {
              case "act":
                return value(JSON.stringify({
                  _tag: "Ready",
                  element: "body",
                  scrolled: false,
                  point: null,
                  draggable: false,
                  checked: null,
                  fill: request.apply ? "guarded" : null,
                  selected: null
                }))
              case "insert":
                return value(JSON.stringify({
                  _tag: "Inserted",
                  inserted: guard.blocked === null,
                  declined: guard.blocked !== null
                }))
              case "fillDisarm":
                yield* Deferred.succeed(disarmed, undefined)
                return value(JSON.stringify({
                  _tag: "FillGuard",
                  blocked: guard.blocked,
                  unsafe: false,
                  accepted: guard.accepted,
                  closing: true
                }))
              case "fillGuard":
                return value(JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false }))
              default:
                return assert.fail(request.op)
            }
          })
        })))
      )
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const fill = yield* page.locator("body").fill("After").pipe(Effect.result, Effect.forkChild)
        yield* Deferred.await(disarmed)
        // The browser reports the close only after the guard's answer has been read
        for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
        yield* page.close()
        const result = yield* Fiber.join(fill)
        assert.strictEqual(result._tag, guard.blocked === null ? "Success" : "Failure", String(result))
        if (result._tag === "Failure") {
          assert(Target.isTargetGone(result.failure))
          assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: page.id })
        }
      })).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped))
}

it.effect("completes a delivered guarded fill without waiting for the page to end when disarm reports closing", () =>
  Effect.gen(function*() {
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        textInsertion: "editingCommand",
        realm: () => Effect.succeed("fill-realm" as Target.RealmId),
        evaluate: Effect.fnUntraced(function*(_realm, call) {
          const value = (text: string) => ({ _tag: "Value", value: { type: "string", value: text } }) as const
          if (call.functionDeclaration === Engine.install) return value("installed")
          const argument = call.arguments[0]
          assert(argument?._tag === "Value" && argument.value.type === "string")
          const request = JSON.parse(argument.value.value) as Engine.Request
          switch (request.op) {
            case "act":
              return value(JSON.stringify({
                _tag: "Ready",
                element: "body",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null
              }))
            case "insert":
              return value(JSON.stringify({ _tag: "Inserted", inserted: true, declined: false }))
            case "fillDisarm":
              return value(JSON.stringify({
                _tag: "FillGuard",
                blocked: null,
                unsafe: false,
                accepted: true,
                closing: true
              }))
            case "fillGuard":
              return value(JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false }))
            default:
              return assert.fail(request.op)
          }
        })
      })))
    )
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* page.locator("body").fill("After")
      assert.strictEqual((yield* page.status)._tag, "Open")
    })).pipe(Effect.provide(layer))
  }).pipe(Effect.scoped))

it.effect("rejects a live document whose fill guard engine is missing", () =>
  Effect.gen(function*() {
    const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
    const guarding = yield* Deferred.make<void>()
    let inputs = 0
    let finishedAt: number | undefined
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("fill-realm" as Target.RealmId),
        dispatchInput: () =>
          Effect.sync(() => {
            inputs++
          }),
        evaluate: Effect.fnUntraced(function*(_realm, call) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          const argument = call.arguments[0]
          assert(argument?._tag === "Value" && argument.value.type === "string")
          const request = JSON.parse(argument.value.value) as Engine.Request
          if (request.op === "fillGuard") {
            return {
              _tag: "Value",
              value: {
                type: "string",
                value: JSON.stringify({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: false })
              }
            } as const
          }
          if (request.op === "fillDisarm") {
            yield* Deferred.succeed(guarding, undefined)
            return { _tag: "Value", value: { type: "string", value: Engine.missing } } as const
          }
          assert(request.op === "act" && request.action._tag === "Fill")
          return {
            _tag: "Value",
            value: {
              type: "string",
              value: JSON.stringify({
                _tag: "Ready",
                element: "p#target",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: request.apply ? "guarded" : null,
                selected: null
              })
            }
          } as const
        })
      })))
    )
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const startedAt = clock.now()
      const pending = yield* page.locator("#target").fill("new").pipe(
        Deadline.within("1 second"),
        Effect.flip,
        Effect.tap(() =>
          Effect.sync(() => {
            finishedAt = clock.now()
          })
        ),
        Effect.forkChild
      )
      yield* Deferred.await(guarding)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(pending)
      assert.strictEqual(inputs, 1)
      assert.strictEqual(
        finishedAt,
        startedAt,
        "a live engine's missing response must fail without waiting for document end"
      )
      assert.strictEqual(error._tag, "LocatorError")
      if (error._tag === "LocatorError") {
        assert.strictEqual(error.reason._tag, "BackendFailure")
      }
    })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
  }).pipe(Effect.scoped))

const guardCleanup = Effect.fnUntraced(function*(disarm: "gone" | "missing", ends: boolean) {
  const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
  const guarding = yield* Deferred.make<void>()
  const cleaned = yield* Deferred.make<void>()
  const warnings: Array<string> = []
  const logger = Logger.make((options) => {
    const message = (options.message as ReadonlyArray<string>).join(" ")
    if (options.logLevel === "Warn") warnings.push(message)
  })
  let connection: Adapter.AdapterConnection | undefined
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => (connection = {
      ...adapter,
      realm: () => Effect.succeed("fill-realm" as Target.RealmId),
      evaluate: Effect.fnUntraced(function*(_realm, call) {
        if (call.functionDeclaration === Engine.install) {
          return { _tag: "Value", value: { type: "string", value: "installed" } } as const
        }
        const argument = call.arguments[0]
        assert(argument?._tag === "Value" && argument.value.type === "string")
        const request = JSON.parse(argument.value.value) as Engine.Request
        if (request.op === "fillGuard") {
          yield* Deferred.succeed(guarding, undefined)
          return yield* Effect.never
        }
        if (request.op === "fillDisarm") {
          yield* Deferred.succeed(cleaned, undefined)
          if (disarm === "missing") {
            return { _tag: "Value", value: { type: "string", value: Engine.missing } } as const
          }
          // The navigation destroyed the realm; the model hasn't yet dropped the document.
          return yield* Effect.fail(
            new Adapter.AdapterError({
              reason: {
                _tag: "Gone",
                target: { _tag: "Realm", id: "fill-realm" as Target.RealmId },
                reason: new Target.RealmDestroyed({})
              }
            })
          )
        }
        assert(request.op === "act" && request.action._tag === "Fill")
        return {
          _tag: "Value",
          value: {
            type: "string",
            value: JSON.stringify({
              _tag: "Ready",
              element: "p#target",
              scrolled: false,
              point: null,
              draggable: false,
              checked: null,
              fill: request.apply ? "guarded" : null,
              selected: null
            })
          }
        } as const
      })
    })))
  )
  yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const pending = yield* page.locator("#target").fill("new").pipe(
      Deadline.within("1 second"),
      Effect.flip,
      Effect.forkChild
    )
    yield* Deferred.await(guarding)
    yield* TestClock.adjust("1 second")
    yield* Fiber.join(pending)
    yield* Deferred.await(cleaned)
    if (ends) {
      yield* connection!.navigate(page.id, "https://example.test/next", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
    }
    // Past the cleanup's default budget when nothing ends the document
    yield* TestClock.adjust(ends ? "1 second" : "10 minutes")
    assert.strictEqual(warnings.length, disarm === "gone" && ends ? 0 : 1)
  })).pipe(
    Effect.provide(layer),
    Effect.provideService(BrowserClock.CurrentClock, clock),
    Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
  )
}, Effect.scoped)

it.effect(
  "does not leave input blocked when navigation destroys the realm during guard cleanup",
  () => guardCleanup("gone", true)
)

it.effect(
  "keeps input blocked when the realm is destroyed but the document is still live at the cleanup's deadline",
  () => guardCleanup("gone", false)
)

it.effect("keeps input blocked when a live document's engine is missing during guard cleanup", () =>
  guardCleanup("missing", true))

for (const boundary of ["unanswered", "set", "type", "guarded", "confirmed"] as const) {
  it.effect(`accounts for fill at the ${boundary} boundary`, () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      const reached = yield* Deferred.make<void>()
      let record: Operation.Record | undefined
      let inputs = 0
      let disarms = 0
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          realm: () => Effect.succeed("fill-boundary-realm" as Target.RealmId),
          dispatchInput: Effect.fnUntraced(function*() {
            inputs++
            if (boundary === "confirmed") return
            yield* Deferred.succeed(reached, undefined)
            return yield* Effect.never
          }),
          evaluate: Effect.fnUntraced(function*(_realm, call) {
            if (call.functionDeclaration === Engine.install) {
              return { _tag: "Value", value: { type: "string", value: "installed" } } as const
            }
            const argument = call.arguments[0]
            assert(argument?._tag === "Value" && argument.value.type === "string")
            const request = JSON.parse(argument.value.value) as Engine.Request
            if (request.op === "fillGuard" || request.op === "fillDisarm") {
              if (request.op === "fillDisarm" && boundary === "confirmed" && disarms++ === 0) {
                yield* Deferred.succeed(reached, undefined)
                return yield* Effect.never
              }
              return {
                _tag: "Value",
                value: {
                  type: "string",
                  value: JSON.stringify({
                    _tag: "FillGuard",
                    blocked: null,
                    unsafe: false,
                    accepted: true
                  })
                }
              } as const
            }
            assert(request.op === "act" && request.action._tag === "Fill")
            if (request.apply) {
              record = yield* Operation.record
              if (boundary === "unanswered") {
                yield* Deferred.succeed(reached, undefined)
                return yield* Effect.never
              }
            }
            return {
              _tag: "Value",
              value: {
                type: "string",
                value: JSON.stringify({
                  _tag: "Ready",
                  element: "input#target",
                  scrolled: false,
                  point: null,
                  draggable: false,
                  checked: null,
                  fill: request.apply ? (boundary === "confirmed" ? "guarded" : boundary) : null,
                  selected: null
                })
              }
            } as const
          })
        })))
      )
      yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        if (boundary === "set") {
          yield* page.locator("#target").fill("new")
          assert.strictEqual(inputs, 0)
          assert.deepStrictEqual(record?.dispatch, { _tag: "Acknowledged", result: "ok" })
          return
        }
        const pending = yield* page.locator("#target").fill("new").pipe(
          Deadline.within("1 second"),
          Effect.flip,
          Effect.forkChild
        )
        yield* Deferred.await(reached)
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(pending)
        assert(Deadline.isTimeout(error))
        assert.strictEqual(inputs, boundary === "unanswered" ? 0 : 1)
        assert.deepStrictEqual(
          error.diagnostics.dispatch,
          boundary === "confirmed"
            ? { _tag: "Acknowledged", result: "ok" }
            : { _tag: "MayHaveBeenSent" }
        )
        assert.strictEqual(error.phase, boundary === "confirmed" ? "postcondition" : "dispatchedUnconfirmed")
        if (boundary === "confirmed") assert.strictEqual(disarms, 2)
      })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    }).pipe(Effect.scoped))
}

// A frame can commit while an element lookup resolves: the engine then answers from the new document, so the
// node it returns belongs to `committed` while the lookup was routed to the page's earlier `current` document.
// `lookups` gives what each successive engine call returns, as node documents; later calls return undefined.
const withCommittedLookup = <A, E, R>(
  lookups: (documents: { readonly current: Target.DocumentId; readonly committed: Target.DocumentId }) => ReadonlyArray<
    ReadonlyArray<Target.DocumentId>
  >,
  body: (input: {
    readonly page: Effect.Success<ReturnType<typeof Browser.newPage>>
    readonly current: Target.DocumentId
    readonly committed: Target.DocumentId
    readonly realms: Array<Target.DocumentId>
  }) => Effect.Effect<A, E, R>
) => {
  const committed = "committed-frame-document" as Target.DocumentId
  const realms: Array<Target.DocumentId> = []
  const queue: Array<ReadonlyArray<Target.DocumentId>> = []
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({
        entries: Fake.capabilities.map((entry) =>
          entry.name === "isolatedWorlds" ? { ...entry, status: "supported", limitations: [] } : entry
        )
      })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      realm: (document) =>
        Effect.sync(() => {
          realms.push(document)
          return "realm" as Target.RealmId
        }),
      evaluate: (_realm, call) =>
        Effect.sync(() => {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          const next = queue.shift()
          if (next === undefined) return { _tag: "Value", value: { type: "undefined" } } as const
          const nodes = next.map((document, index) => ({
            type: "node" as const,
            node: { document, binding: `node-${index}` }
          }))
          return {
            _tag: "Value",
            value: nodes.length === 1 ? nodes[0]! : { type: "array" as const, value: nodes }
          } as const
        })
    })))
  )
  return Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const { entry, runtime } = Handles.page(page)
    const current = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
    queue.push(...lookups({ current, committed }))
    return yield* body({ page, current, committed, realms })
  })).pipe(Effect.provide(layer))
}

it.effect("evaluate runs in the realm of the bound node's document when a frame commits during resolution", () =>
  withCommittedLookup(({ committed }) => [[committed]], ({ committed, page, realms }) =>
    Effect.gen(function*() {
      yield* page.locator("#target").evaluate((element: { id: string }) => element.id).pipe(Effect.ignore)
      assert.strictEqual(realms.at(-1), committed, "the realm comes from node.document, not the routed document")
    })))

it.effect("evaluateAll runs in the realm of the bound nodes' document when a frame commits during resolution", () =>
  withCommittedLookup(
    ({ committed }) => [[committed, committed]],
    ({ committed, page, realms }) =>
      Effect.gen(function*() {
        yield* page.locator("li").evaluateAll((elements: ReadonlyArray<unknown>) => elements.length).pipe(Effect.ignore)
        assert.strictEqual(realms.at(-1), committed, "the realm comes from the nodes' document")
      })
  ))

const syntheticDrag = (from: Locator.Locator, to: Locator.Locator) =>
  Operation.named("Locator.dragTo")(
    Effect.flatMap(Operation.record, (record) =>
      ((from as any).syntheticDrag(
        to,
        undefined,
        record,
        (hint: string) => () => record.timeout(Option.some(hint)),
        undefined,
        // The points the drag's checks found, in the document's viewport
        { x: 0, y: 0 },
        { x: 0, y: 0 }
      )) as Effect.Effect<unknown, unknown>)
  ).pipe(Effect.flip, Effect.option)

it.effect("a synthetic dragTo runs in the realm of the bound nodes' document when a frame commits during resolution", () =>
  withCommittedLookup(
    ({ committed }) => [[committed], [committed]],
    ({ committed, page, realms }) =>
      Effect.gen(function*() {
        const error = yield* syntheticDrag(page.locator("#a"), page.locator("#b"))
        const reason = Option.isSome(error) ? (error.value as any).reason?._tag : undefined
        assert.notStrictEqual(reason, "InvalidInput", "same-document nodes refused as a cross-document drag")
        assert.strictEqual(realms.at(-1), committed)
      })
  ))

it.effect("a synthetic dragTo refuses nodes of different documents when only one lookup straddled the commit", () =>
  withCommittedLookup(({ committed, current }) => [[committed], [current]], ({ page }) =>
    Effect.gen(function*() {
      const error = yield* syntheticDrag(page.locator("#a"), page.locator("#b"))
      assert.strictEqual(Option.isSome(error) ? (error.value as any).reason?._tag : undefined, "InvalidInput")
    })))

it.effect("evaluateAll uses the committed document for an empty match set after realm acquisition crosses a commit", () =>
  Effect.gen(function*() {
    let acquire = Effect.void
    let acquired = false
    const requested: Array<Target.DocumentId> = []
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({
          entries: Fake.capabilities.map((entry) =>
            entry.name === "isolatedWorlds" ? { ...entry, status: "supported", limitations: [] } : entry
          )
        })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        // A realm acquired for a document is that document's, or the document has ended: the commit during
        // the first acquisition ends the requested document, so its realm fails and the lookup routes again.
        realm: Effect.fnUntraced(function*(document) {
          requested.push(document)
          if (!acquired) {
            acquired = true
            yield* acquire
            return yield* Effect.fail(
              new Adapter.AdapterError({
                reason: {
                  _tag: "Gone",
                  target: { _tag: "Document", id: document },
                  reason: new Target.DocumentReplaced({})
                }
              })
            )
          }
          return "committed-realm" as Target.RealmId
        }),
        evaluate: (_realm, call) =>
          Effect.succeed({
            _tag: "Value",
            value: call.functionDeclaration === Engine.install
              ? { type: "string", value: "installed" }
              : call.functionDeclaration === Engine.element
              ? { type: "array", value: [] }
              : { type: "number", value: 0 }
          })
      })))
    )
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { entry, runtime } = Handles.page(page)
      const previous = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
      acquire = runtime.model.adapter.navigate(entry.id, "https://example.test/committed", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
        .pipe(Effect.asVoid, Effect.orDie)
      assert.strictEqual(yield* page.locator(".absent").evaluateAll((elements) => elements.length), 0)
      const committed = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
      assert.notStrictEqual(committed, previous)
      assert.deepStrictEqual(requested.slice(0, 2), [previous, committed], "the lookup routes again to the replacement")
      assert.strictEqual(requested.at(-1), committed, "the empty snapshot's callback runs in the replacement document")
    }).pipe(Effect.scoped, Effect.provide(layer))
  }))

it.effect("evaluateAll does not move an empty snapshot to a document committed after the query ran", () =>
  Effect.gen(function*() {
    let beforeReply = Effect.void
    const requested: Array<Target.DocumentId> = []
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({
          entries: Fake.capabilities.map((entry) =>
            entry.name === "isolatedWorlds" ? { ...entry, status: "supported", limitations: [] } : entry
          )
        })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: (document) =>
          Effect.sync(() => {
            requested.push(document)
            return "searched-realm" as Target.RealmId
          }),
        evaluate: Effect.fnUntraced(function*(_realm, call) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          if (call.functionDeclaration === Engine.element) {
            // The query already produced its empty snapshot; a navigation is folded before its reply is consumed.
            const result = { _tag: "Value", value: { type: "array", value: [] } } as const
            yield* beforeReply
            return result
          }
          return { _tag: "Value", value: { type: "number", value: 0 } } as const
        })
      })))
    )
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const { entry, runtime } = Handles.page(page)
      const searched = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
      beforeReply = runtime.model.adapter.navigate(entry.id, "https://example.test/replacement", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      }).pipe(Effect.asVoid, Effect.orDie)
      yield* page.locator(".absent").evaluateAll((elements) => elements.length)
      const current = Option.getOrThrow(yield* runtime.model.documentOf(entry.id))
      assert.notStrictEqual(current, searched)
      assert.strictEqual(
        requested.at(-1),
        searched,
        "an empty snapshot must not dispatch its callback in an unsearched document"
      )
    }).pipe(Effect.scoped, Effect.provide(layer))
  }))

/** An engine call the browser never answers: the action's Timeout says so, whichever round it was in. */
describe("an action whose engine call is unanswered at the deadline", () => {
  for (const held of ["first", "underPermit"] as const) {
    it.effect(
      held === "first"
        ? "keeps the adapter's hint when the first round's call is unanswered"
        : "keeps the adapter's hint when the round under the input permit is unanswered",
      () =>
        Effect.gen(function*() {
          const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
          const sent = yield* Deferred.make<void>()
          let rounds = 0
          const layer = BrowserImpl.layer((sink) =>
            Fake.connect([], {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
            })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
              ...adapter,
              realm: () => Effect.succeed("held-realm" as Target.RealmId),
              evaluate: Effect.fnUntraced(function*(_realm, call) {
                if (call.functionDeclaration === Engine.install) {
                  return { _tag: "Value", value: { type: "string", value: "installed" } } as const
                }
                rounds++
                if (held === "first" || rounds === 2) {
                  yield* Deferred.succeed(sent, undefined)
                  // The reply comes after the deadline, if at all
                  return yield* Effect.never
                }
                return {
                  _tag: "Value",
                  value: {
                    type: "string",
                    value: JSON.stringify({
                      _tag: "Ready",
                      element: "<input>",
                      scrolled: false,
                      point: { x: 1, y: 1 },
                      draggable: false,
                      checked: null,
                      fill: null,
                      selected: null
                    })
                  }
                } as const
              })
            })))
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            // Hover's rounds check without applying, so no input is sent before the held call
            const target = page.locator("#target")
            const pending = yield* (held === "first" ? target.focus() : target.hover()).pipe(
              Deadline.within("300 millis"),
              Effect.flip,
              Effect.forkChild
            )
            yield* Deferred.await(sent)
            yield* TestClock.adjust("300 millis")
            const error = yield* Fiber.join(pending)
            assert(Deadline.isTimeout(error), String(error))
            assert.strictEqual(error.operation, held === "first" ? "Locator.focus" : "Locator.hover")
            assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "NotSent" })
            assert.strictEqual(rounds, held === "first" ? 1 : 2)
            assert.deepStrictEqual(
              error.hint,
              Option.some("The browser didn't answer the call into the page before the deadline")
            )
          })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
        }).pipe(Effect.scoped)
    )
  }
})

/**
 * A call an action makes inside an attempt, left unanswered at the deadline: what the action had seen words the hint,
 * unless its input may have reached the page or the browser already acknowledged it.
 */
describe("a call inside an action's attempt that is unanswered at the deadline", () => {
  const unanswered = "The browser didn't answer the call into the page before the deadline"
  const outside = "The element is outside the viewport, even after it was scrolled into view"
  const matching = "Waiting for one element to match the locator"
  const sent = "The input was sent and the browser hadn't confirmed it by the deadline; " +
    "a dialog it opened may still be deciding"

  interface Call {
    /** The engine request the call carries, or `element` for a lookup and `function` for any other. */
    readonly op: Engine.Request["op"] | "element" | "function"
    /** How many calls of this `op` came before. */
    readonly nth: number
    /** The steps of an `act` request, as text. */
    readonly text: string
  }

  const string = (value: unknown) =>
    ({ _tag: "Value", value: { type: "string", value: JSON.stringify(value) } }) as const
  const ready = (fields: { readonly draggable?: boolean; readonly fill?: "guarded" } = {}) =>
    string({
      _tag: "Ready",
      element: "<input>",
      scrolled: false,
      point: { x: 1, y: 1 },
      draggable: fields.draggable ?? false,
      checked: null,
      fill: fields.fill ?? null,
      selected: null
    })
  const notReady = string({
    _tag: "NotReady",
    reason: { _tag: "OutsideViewport" },
    history: [{ _tag: "OutsideViewport" }],
    scrolled: true,
    alignment: 0,
    checked: true
  })
  const guarded = string({ _tag: "FillGuard", blocked: null, unsafe: false, accepted: true })

  /**
   * Runs `action` with 300 ms against a page whose calls `answer` answers, `"hold"` for the call that never is and an
   * `AdapterError` for one the adapter fails, and gives the action's error. A lookup finds an element unless answered
   * otherwise, and an engine round finds it ready.
   */
  const failed = Effect.fnUntraced(function*<E>(
    options: {
      readonly answer: (call: Call) => Adapter.RemoteResult | Adapter.AdapterError | "hold" | undefined
      /** The page's context leaves its dialogs for the caller to decide, so one nothing decides blocks it. */
      readonly leaveDialogs?: boolean
      /** Runs once a call is held, before the clock moves past the deadline. */
      readonly onHeld?: (
        emit: (fact: Adapter.Fact) => Effect.Effect<void>,
        page: Page.Page
      ) => Effect.Effect<void>
      readonly textInsertion?: Adapter.AdapterConnection["textInsertion"]
      /** The action sleeps before the held call: the clock moves past the sleep once the first lookup answered. */
      readonly sleeps?: boolean
      readonly holdRealmAfterLookups?: number
    },
    action: (page: Page.Page) => Effect.Effect<unknown, E>
  ) {
    const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
    const held = yield* Deferred.make<void>()
    const looked = yield* Deferred.make<void>()
    const counts = new Map<string, number>()
    let emit!: (fact: Adapter.Fact) => Effect.Effect<void>
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({
          entries: Fake.capabilities.map((entry) =>
            entry.name === "input.native" || entry.name === "input.dragAndDrop"
              ? { ...entry, status: "supported" as const, limitations: [] }
              : entry
          )
        })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => (emit = sink, {
        ...adapter,
        ...(options.textInsertion === undefined ? {} : { textInsertion: options.textInsertion }),
        dispatchInput: () => Effect.void,
        contentFrame: () => Effect.succeedSome(Target.NavigableId.make("child")),
        realm: (document) =>
          options.holdRealmAfterLookups !== undefined && counts.get("element") === options.holdRealmAfterLookups
            ? Effect.andThen(Deferred.succeed(held, undefined), Effect.never)
            : Effect.succeed(Target.RealmId.make(document)),
        evaluate: Effect.fnUntraced(function*(realm, call) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          const argument = call.arguments[0]
          const text = argument?._tag === "Value" && argument.value.type === "string" ? argument.value.value : ""
          const op: Call["op"] = call.functionDeclaration === Engine.run
            ? (JSON.parse(text) as Engine.Request).op
            : call.functionDeclaration === Engine.element
            ? "element"
            : "function"
          const nth = counts.get(op) ?? 0
          counts.set(op, nth + 1)
          const answered = options.answer({ op, nth, text })
          if (answered === "hold") {
            yield* Deferred.succeed(held, undefined)
            return yield* Effect.never
          }
          if (op === "element") yield* Deferred.succeed(looked, undefined)
          if (answered instanceof Adapter.AdapterError) return yield* Effect.fail(answered)
          if (answered !== undefined) return answered
          if (op === "element") {
            const node = { type: "node", node: { document: realm as string as Target.DocumentId, binding: "found" } }
            // A lookup that identifies an iframe answers with its identity and visibility beside the node
            return {
              _tag: "Value",
              value: text.includes("iframe")
                ? {
                  type: "array",
                  value: [node, { type: "string", value: "identity" }, { type: "string", value: "visible" }]
                }
                : node
            } as Adapter.RemoteResult
          }
          if (op === "disarm") return string({ _tag: "Guarded", blocked: null, decided: false })
          if (op === "fillGuard" || op === "fillDisarm" || op === "fillWatch") return guarded
          if (op === "act") return ready()
          return { _tag: "Value", value: { type: "undefined" } } as const
        })
      })))
    )
    return yield* Effect.scoped(Effect.gen(function*() {
      const page = options.leaveDialogs === true
        ? yield* (yield* Browser.newContext({ dialogs: "leaveOpen" })).newPage
        : yield* Browser.newPage()
      const child = Target.NavigableId.make("child")
      yield* emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
      yield* emit({
        _tag: "DocumentCommitted",
        navigable: child,
        document: Target.DocumentId.make("child-document"),
        url: "https://example.com/child" as Url.Url,
        origin: "https://example.com",
        name: Option.none(),
        createdBy: { _tag: "Navigation", navigation: "child-navigation" as PageNavigation.Id },
        replaced: Option.none(),
        evidence: "test"
      })
      const pending = yield* action(page).pipe(
        Deadline.within("300 millis"),
        Effect.flip,
        Effect.forkChild
      )
      if (options.sleeps === true) {
        yield* Deferred.await(looked)
        yield* TestClock.adjust("50 millis")
      }
      // An action that fails on an answer holds no call
      yield* Effect.raceFirst(
        Deferred.await(held).pipe(
          Effect.andThen(options.onHeld?.(emit, page) ?? Effect.void),
          Effect.andThen(TestClock.adjust("300 millis"))
        ),
        Fiber.await(pending)
      )
      return yield* Fiber.join(pending)
    })).pipe(Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
  }, Effect.scoped)

  /** `failed`, for an action that fails with its `Timeout`. */
  const timedOut = Effect.fnUntraced(function*<E>(
    options: Parameters<typeof failed>[0],
    action: (page: Page.Page) => Effect.Effect<unknown, E>
  ) {
    const error = yield* failed(options, action)
    assert(Deadline.isTimeout(error), String(error))
    return error
  })

  /** The action's first check finds the element outside the viewport, and the next finds it ready. */
  const seen = (
    call: Call,
    fields?: Parameters<typeof ready>[0]
  ): Adapter.RemoteResult | undefined => call.op === "act" ? call.nth === 0 ? notReady : ready(fields) : undefined

  const dragTo = (page: Page.Page) => page.locator("#source").dragTo(page.locator("#off"))
  const syntheticDragTo = (page: Page.Page) =>
    page.locator("#source").dragTo(page.locator("#off"), { html: "synthetic" })
  const bytes = FileInput.bytes("a.txt", "text/plain", new Uint8Array([1]))

  const expectHint = Effect.fnUntraced(function*<E>(
    hint: string,
    dispatch: "NotSent" | "MayHaveBeenSent" | "Acknowledged",
    options: Parameters<typeof timedOut>[0],
    action: (page: Page.Page) => Effect.Effect<unknown, E>
  ) {
    const error = yield* timedOut(options, action)
    assert.strictEqual(error.diagnostics.dispatch._tag, dispatch)
    assert.deepStrictEqual(error.hint, Option.some(hint))
  })

  it.effect("a drag whose target check is unanswered says what the target's earlier check saw", () => {
    let rounds = 0
    return expectHint(outside, "NotSent", {
      answer: (call) => {
        if (call.op !== "act" || !call.text.includes("#off")) return undefined
        return rounds++ === 0 ? notReady : "hold"
      }
    }, dragTo)
  })

  it.effect("a drag whose target's frame translation is unanswered says what the target's earlier check saw", () => {
    let rounds = 0
    return expectHint(outside, "NotSent", {
      answer: (call) => {
        // Routing to the target asks its iframe too: the translation is what follows the round that found it ready
        if (call.op === "frame") {
          return rounds === 2 ? "hold" : string({
            _tag: "Frame",
            held: true,
            scrolled: false,
            covered: null,
            scroll: { x: 0, y: 0 },
            matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
            viewport: { left: 0, top: 0, right: 100, bottom: 100 }
          })
        }
        if (call.op !== "act" || !call.text.includes("#off")) return undefined
        return rounds++ === 0 ? notReady : ready()
      }
    }, (page) => page.locator("#source").dragTo(page.frame(page.locator("iframe")).locator("#off")))
  })

  it.effect("a drag whose target's first check is unanswered says the browser didn't answer", () =>
    expectHint(unanswered, "NotSent", {
      answer: (call) => call.op === "act" && call.text.includes("#off") ? "hold" : undefined
    }, dragTo))

  /** What the drag's target check, or the lookup of its target, gets in place of an element. */
  const several = string({
    _tag: "Strict",
    count: 2,
    visible: 2,
    candidates: [{ description: "<div>", visible: true }, { description: "<div>", visible: true }]
  })

  const expectTargetError = Effect.fnUntraced(function*<E>(
    reason: Locator.LocatorErrorReason["_tag"],
    dispatch: "NotSent" | "MayHaveBeenSent",
    options: Parameters<typeof failed>[0],
    action: (page: Page.Page) => Effect.Effect<unknown, E>
  ) {
    const error = yield* failed(options, action)
    assert(Locator.isLocatorError(error), String(error))
    assert.strictEqual(error.operation, "Locator.dragTo")
    assert.strictEqual(error.reason._tag, reason, error.message)
    assert.strictEqual(error.diagnostics.dispatch._tag, dispatch)
    return error
  })

  const onTarget = (call: Call) => call.op === "act" && call.text.includes("#off")

  it.effect("a drag whose target is a stale ref fails at once, naming the target", () =>
    Effect.gen(function*() {
      const error = yield* expectTargetError("StaleRef", "NotSent", {
        answer: (call) => onTarget(call) ? string({ _tag: "StaleRef", why: "Replaced" }) : undefined
      }, dragTo)
      assert.include(error.locator, "#off")
    }))

  it.effect("a drag whose target check the adapter fails raises that failure", () =>
    expectTargetError("BackendFailure", "NotSent", {
      answer: (call) =>
        onTarget(call)
          ? new Adapter.AdapterError({
            reason: new Reason.BackendFailure({ kind: "Rejected", method: "evaluate", hint: "refused" })
          })
          : undefined
    }, dragTo))

  it.effect("a drag whose target check a dialog blocks fails with PromptBlocking", () =>
    expectTargetError("PromptBlocking", "NotSent", {
      answer: (call) => onTarget(call) ? "hold" : undefined,
      leaveDialogs: true,
      onHeld: (emit, page) =>
        emit({
          _tag: "ObligationOpened",
          obligation: "dialog" as Adapter.ObligationId,
          subject: {
            _tag: "Prompt",
            prompt: "prompt" as Dialog.PromptId,
            page: Handles.page(page).entry.id,
            kind: "alert",
            message: "blocking",
            defaultValue: ""
          }
        })
    }, dragTo))

  for (
    const [name, action] of [
      ["an evaluation on an element", (page: Page.Page) => page.locator("#on").evaluate((element) => element.tagName)],
      ["a file selection", (page: Page.Page) =>
        page.locator("#on").setInputFiles({
          name: "a.txt",
          mimeType: "text/plain",
          buffer: new Uint8Array([97])
        })]
    ] as const
  ) {
    it.effect(`${name} whose world a dialog keeps from being made fails with PromptBlocking`, () =>
      Effect.gen(function*() {
        const error = yield* failed<unknown>({
          answer: () => undefined,
          leaveDialogs: true,
          holdRealmAfterLookups: 1,
          onHeld: (emit, page) =>
            emit({
              _tag: "ObligationOpened",
              obligation: "dialog" as Adapter.ObligationId,
              subject: {
                _tag: "Prompt",
                prompt: "prompt" as Dialog.PromptId,
                page: Handles.page(page).entry.id,
                kind: "alert",
                message: "blocking",
                defaultValue: ""
              }
            })
        }, action)
        assert.include(String(error), "PromptBlocking")
      }))
  }

  it.effect("a synthetic drag whose target matches several elements as the drag begins fails with StrictViolation", () =>
    Effect.gen(function*() {
      const error = yield* expectTargetError("StrictViolation", "NotSent", {
        answer: (call) =>
          call.op === "element" && call.text.includes("#off") ? several : seen(call, { draggable: true })
      }, syntheticDragTo)
      assert.include(error.locator, "#off")
    }))

  it.effect("a synthetic drag whose target matches nothing as the drag begins names the target", () =>
    Effect.gen(function*() {
      const error = yield* expectTargetError("NoMatch", "NotSent", {
        answer: (call) =>
          call.op === "element" && call.text.includes("#off")
            ? string({ _tag: "NoMatch" })
            : seen(call, { draggable: true })
      }, syntheticDragTo)
      assert.strictEqual(error.locator, `page.locator("#off")`)
    }))

  for (
    const [name, action] of [
      ["setInputFiles", (page: Page.Page) => page.locator("#file").setInputFiles(bytes)],
      ["drop", (page: Page.Page) => page.locator("#zone").drop({ data: { "text/plain": "x" } })]
    ] as const
  ) {
    it.effect(`${name} whose lookup after the checks is unanswered says what the checks saw`, () =>
      expectHint(outside, "NotSent", {
        answer: (call) => call.op === "element" ? "hold" : seen(call)
      }, action))
  }

  it.effect("setInputFiles whose check of the selection is unanswered says what the checks saw", () =>
    expectHint(
      outside,
      "NotSent",
      {
        answer: (call) => call.op === "function" ? "hold" : seen(call)
      },
      (page) =>
        page.locator("#file").setInputFiles([
          FileInput.remote("/files/a.txt" as FilePath.Remote),
          FileInput.remote("/files/b.txt" as FilePath.Remote)
        ])
    ))

  it.effect("a drop whose files are still being sent says what the checks saw", () =>
    expectHint(outside, "NotSent", {
      answer: (call) => call.op === "function" ? "hold" : seen(call)
    }, (page) => page.locator("#zone").drop({ files: bytes })))

  it.effect("a synthetic drag whose lookup is unanswered says what the checks saw", () =>
    expectHint(outside, "NotSent", {
      answer: (call) => call.op === "element" ? "hold" : seen(call, { draggable: true })
    }, syntheticDragTo))

  it.effect("a synthetic drag waiting for the realm after both lookups says what the checks saw", () =>
    expectHint(outside, "NotSent", {
      holdRealmAfterLookups: 2,
      answer: (call) => seen(call, { draggable: true })
    }, syntheticDragTo))

  it.effect("a synthetic drag whose events are unanswered says they may have been sent", () =>
    expectHint(
      "The page didn't answer before the deadline; the drag's events may have been sent",
      "MayHaveBeenSent",
      { answer: (call) => call.op === "function" ? "hold" : seen(call, { draggable: true }) },
      syntheticDragTo
    ))

  it.effect("a fill whose guard is unanswered before the input says what the checks saw", () =>
    expectHint(outside, "NotSent", {
      answer: (call) => call.op === "fillGuard" ? "hold" : seen(call, { fill: "guarded" })
    }, (page) => page.locator("#field").fill("new")))

  it.effect("a fill whose guard is unanswered after the acknowledged input says the browser didn't answer", () =>
    expectHint(unanswered, "Acknowledged", {
      answer: (call) => call.op === "fillDisarm" && call.nth === 0 ? "hold" : seen(call, { fill: "guarded" })
    }, (page) => page.locator("#field").fill("new")))

  it.effect("a fill whose insertion in the page is unanswered says the input was sent", () =>
    expectHint(sent, "MayHaveBeenSent", {
      textInsertion: "editingCommand",
      answer: (call) => call.op === "insert" ? "hold" : seen(call)
    }, (page) => page.locator("#field").fill("new")))

  it.effect("dispatchEvent whose lookup is unanswered after one found nothing says it waits for a match", () =>
    expectHint(matching, "NotSent", {
      sleeps: true,
      answer: (call) => call.op !== "element" ? undefined : call.nth === 0 ? string({ _tag: "NoMatch" }) : "hold"
    }, (page) => page.locator("#target").dispatchEvent("change")))

  it.effect("dispatchEvent whose first lookup is unanswered says the browser didn't answer", () =>
    expectHint(unanswered, "NotSent", {
      answer: (call) => call.op === "element" ? "hold" : undefined
    }, (page) => page.locator("#target").dispatchEvent("change")))
})

describe("UserContext.Options.testIdAttribute", () => {
  const x = { _tag: "String", value: "x", exact: true }
  const testIds = (locator: Locator.ReadonlyLocator): ReadonlyArray<unknown> => {
    const found: Array<unknown> = []
    const visit = (steps: ReadonlyArray<Engine.Step>) => {
      for (const step of steps) {
        if (step._tag === "TestId") found.push(step)
        if (step._tag === "Filter") {
          if (step.has !== null) visit(step.has)
          if (step.hasNot !== null) visit(step.hasNot)
        }
      }
    }
    visit((locator as LocatorImpl).steps)
    return found
  }

  for (
    const name of [
      "",
      "data qa",
      "data\"qa",
      "data'qa",
      "data>qa",
      "data/qa",
      "data=qa",
      "data\u0007qa",
      "data\u{1FFFE}qa",
      "data\u{10FFFF}qa"
    ]
  ) {
    it.effect(`refuses ${JSON.stringify(name)} with InvalidInput before creating a context`, () =>
      Effect.gen(function*() {
        const error = yield* Browser.newContext({ testIdAttribute: name }).pipe(Effect.flip)
        assert(UserContext.isUserContextError(error))
        assert(error.reason._tag === "InvalidInput")
        assert.strictEqual(error.reason.input, "testIdAttribute")
      }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
  }

  it.effect("takes the test-id attribute of the program that recovers a context, and keeps it when omitted", () =>
    Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* Browser.newContext({ testIdAttribute: "data-qa" })
      const page = yield* context.newPage
      const before = page.getByTestId("x")
      const hooks = ClaimHooks.get(browser)
      yield* hooks.context({ testIdAttribute: "data-test" }, { context: context.id })
      assert.deepStrictEqual(testIds(page.getByTestId("x")), [{ _tag: "TestId", matcher: x, attribute: "data-test" }])
      assert.deepStrictEqual(testIds(before), [{ _tag: "TestId", matcher: x, attribute: "data-qa" }])
      yield* hooks.context({}, { context: context.id })
      assert.deepStrictEqual(testIds(page.getByTestId("x")), [{ _tag: "TestId", matcher: x, attribute: "data-test" }])
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("carries the context's attribute in RegExp getByTestId steps, page-level and relative", () =>
    Effect.gen(function*() {
      const configured = yield* (yield* Browser.newContext({ testIdAttribute: "data-qa" })).newPage
      const pattern = { _tag: "RegExp", source: "^row-", flags: "i" }
      const qa = { _tag: "TestId", matcher: pattern, attribute: "data-qa" }
      assert.deepStrictEqual(testIds(configured.getByTestId(/^row-/i)), [qa])
      assert.deepStrictEqual(
        testIds(configured.locator("li").filter({ has: Locator.relative.getByTestId(/^row-/i) })),
        [qa]
      )
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("fixes the context's attribute in every getByTestId step, relative ones where they're placed", () =>
    Effect.gen(function*() {
      const configured = yield* (yield* Browser.newContext({ testIdAttribute: "data-qa" })).newPage
      const sibling = yield* (yield* Browser.newContext()).newPage
      const qa = { _tag: "TestId", matcher: x, attribute: "data-qa" }
      const standard = { _tag: "TestId", matcher: x, attribute: "data-testid" }
      assert.deepStrictEqual(testIds(configured.getByTestId("x")), [qa])
      assert.deepStrictEqual(testIds(configured.locator("main").getByTestId("x")), [qa])
      assert.deepStrictEqual(testIds(configured.frame(configured.locator("iframe")).getByTestId("x")), [qa])
      assert.deepStrictEqual(testIds(sibling.getByTestId("x")), [standard])
      const relative = Locator.relative.getByTestId("x")
      assert.deepStrictEqual(
        testIds(configured.locator("li").filter({ has: relative, hasNot: relative })),
        [qa, qa]
      )
      assert.deepStrictEqual(testIds(sibling.locator("li").filter({ has: relative })), [standard])
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

describe("Page.anyFrame", () => {
  it.effect("prints the search where the chain starts it", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      assert.strictEqual(String(page.anyFrame.locator("#x")), `Locator(page.anyFrame.locator("#x"))`)
      assert.strictEqual(
        String(page.frame(page.locator("iframe")).anyFrame.getByRole("button")),
        `Locator(page.frame(page.locator("iframe")).anyFrame.getByRole("button"))`
      )
      assert.strictEqual(
        String(page.anyFrame.frame(page.anyFrame.locator("#checkout")).locator("a")),
        `Locator(page.frame(page.anyFrame.locator("#checkout")).locator("a"))`
      )
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  it.effect("takes operands from the same search, and refuses one from outside it or from another", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const search = page.anyFrame
      const pay = search.getByRole("button", { name: "Pay" })
      // Built from the same search: accepted
      pay.or(search.locator("#pay"))
      pay.and(search.locator("button"))
      // From outside the search
      assert.throws(() => pay.or(page.locator("#pay")), /another frame/)
      assert.throws(() => pay.and(page.frame(page.locator("iframe")).locator("button")), /another frame/)
      // Starting a search of its own, below a frame
      assert.throws(() => pay.or(page.frame(page.locator("iframe")).anyFrame.locator("#pay")), /another frame/)
      // An iframe for `frame` comes from the search too
      assert.throws(() => search.frame(page.locator("iframe")), /isn't in this frame/)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

/**
 * A guarded `fill` whose page closes before its guards are disarmed: during the `insert`, where the engine inserts
 * the text, and otherwise during the `fillDisarm` that follows the browser's own input.
 */
const closingFill = Effect.fnUntraced(function*(options: {
  /** The engine's answer to `insert`, for an adapter that inserts in the page. */
  readonly inserting?: { readonly inserted: boolean; readonly declined: boolean }
  /** The guard that reports a block: the target's, or that of the document holding its frame. */
  readonly blocked?: "target" | "ancestor" | "unsafe"
  /** Whether the guard's wait answers with no report. */
  readonly lost?: boolean
  /** Fills an empty value, which presses Delete, on this backend. */
  readonly deleting?: "cdp" | "bidi"
}) {
  const pending = yield* Deferred.make<void>()
  const answer = yield* Deferred.make<void>()
  const framed = options.blocked === "ancestor"
  let emit!: (fact: Adapter.Fact) => Effect.Effect<void>
  const string = (value: unknown) =>
    ({ _tag: "Value", value: { type: "string", value: JSON.stringify(value) } }) as const
  // A call in flight as the page closes, which fails as its document ends
  const gone = Effect.andThen(
    Deferred.await(answer),
    Effect.fail(
      new Adapter.AdapterError({
        reason: {
          _tag: "Gone",
          target: { _tag: "Realm", id: "fill-realm" as Target.RealmId },
          reason: new Target.RealmDestroyed({})
        }
      })
    )
  )
  const report = (blocked: boolean, unsafe: boolean) =>
    string({ _tag: "FillGuard", blocked: blocked ? "input#other" : null, unsafe, accepted: false })
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info({ ...Fake.info, protocol: options.deleting ?? Fake.info.protocol }),
      capabilities: new Browser.CapabilitySet({
        entries: Fake.capabilities.map((entry) =>
          entry.name === "input.native" ? { ...entry, status: "supported" as const, limitations: [] } : entry
        )
      })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => (emit = sink, {
      ...adapter,
      ...(options.inserting === undefined ? {} : { textInsertion: "beforeInputAndEditingCommand" as const }),
      dispatchInput: () => Effect.void,
      contentFrame: () => Effect.succeedSome(Target.NavigableId.make("child")),
      realm: (document) => Effect.succeed(Target.RealmId.make(document)),
      evaluate: Effect.fnUntraced(function*(realm, call) {
        if (call.functionDeclaration === Engine.install) {
          return { _tag: "Value", value: { type: "string", value: "installed" } } as const
        }
        if (call.functionDeclaration === Engine.element) {
          const node = { type: "node", node: { document: realm as string as Target.DocumentId, binding: "frame" } }
          return {
            _tag: "Value",
            value: {
              type: "array",
              value: [node, { type: "string", value: "identity" }, { type: "string", value: "visible" }]
            }
          } as Adapter.RemoteResult
        }
        const argument = call.arguments[0]
        assert(argument?._tag === "Value" && argument.value.type === "string")
        const request = JSON.parse(argument.value.value) as Engine.Request
        const inFrame = (realm as string) === "child-document"
        const here = framed ? (inFrame ? "target" : "ancestor") : "target"
        switch (request.op) {
          case "act":
            return string({
              _tag: "Ready",
              element: "body",
              scrolled: false,
              point: null,
              draggable: false,
              checked: null,
              fill: request.apply ? "guarded" : null,
              selected: null
            })
          case "frameFocus":
            return string({ _tag: "FrameFocus", held: true, active: null })
          case "fillWatch":
            if (options.lost === true) return string({ _tag: "Styled" })
            if (options.blocked === "unsafe") return report(false, true)
            if (options.blocked === here) return report(true, false)
            return yield* gone
          case "fillGuard":
            return report(false, false)
          case "insert":
            yield* Deferred.succeed(pending, undefined)
            yield* Deferred.await(answer)
            return string({ _tag: "Inserted", ...options.inserting })
          case "fillDisarm":
            if (options.inserting !== undefined) return report(options.inserting.declined, false)
            yield* Deferred.succeed(pending, undefined)
            return yield* gone
          default:
            return assert.fail(request.op)
        }
      })
    })))
  )
  return yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    if (framed) {
      yield* emit({
        _tag: "FrameAdded",
        frame: Target.NavigableId.make("child"),
        parent: page.id,
        page: page.id
      })
      yield* emit({
        _tag: "DocumentCommitted",
        navigable: Target.NavigableId.make("child"),
        document: Target.DocumentId.make("child-document"),
        url: "https://example.com/child" as Url.Url,
        origin: "https://example.com",
        name: Option.none(),
        createdBy: { _tag: "Navigation", navigation: "child-navigation" as PageNavigation.Id },
        replaced: Option.none(),
        evidence: "test"
      })
    }
    const target = framed ? page.frame(page.locator("iframe")).locator("body") : page.locator("body")
    const fill = yield* target.fill(options.deleting === undefined ? "After" : "").pipe(Effect.result, Effect.forkChild)
    yield* Deferred.await(pending)
    yield* page.close()
    if (framed) {
      yield* emit({
        _tag: "NavigableRemoved",
        navigable: Target.NavigableId.make("child"),
        reason: new Target.FrameDetached({}),
        evidence: "test"
      })
    }
    yield* page.closed
    yield* Effect.yieldNow
    yield* Deferred.succeed(answer, undefined)
    const result = yield* Fiber.join(fill)
    if (result._tag === "Success") return "Success"
    return Target.isTargetGone(result.failure) ? "TargetGone" : String(result.failure)
  })).pipe(Effect.provide(layer))
}, Effect.scoped)

for (
  const { canceled, name } of [
    { name: "a page's cancel", canceled: true },
    { name: "its guard's block", canceled: false }
  ]
) {
  it.effect(`${canceled ? "completes" : "fails"} a guarded fill when the page closes during an insert stopped by ${name}`, () =>
    closingFill({ inserting: canceled ? { inserted: true, declined: false } : { inserted: false, declined: true } })
      .pipe(
        Effect.tap((result) => Effect.sync(() => assert.strictEqual(result, canceled ? "Success" : "TargetGone")))
      ))
}

for (
  const { expected, name, options } of [
    { name: "no guard reports a block", expected: "Success", options: {} },
    { name: "the target's guard reports a block", expected: "TargetGone", options: { blocked: "target" } },
    { name: "an ancestor's guard reports a block", expected: "TargetGone", options: { blocked: "ancestor" } },
    { name: "a guard couldn't cancel the input", expected: "TargetGone", options: { blocked: "unsafe" } },
    { name: "a guard's answer is lost while the page is open", expected: "TargetGone", options: { lost: true } }
  ] as const
) {
  it.effect(`settles a guarded fill whose page closes before disarm answers as ${expected} where ${name}`, () =>
    closingFill(options).pipe(
      Effect.tap((result) => Effect.sync(() => assert.strictEqual(result, expected)))
    ))
}

for (
  const { protocol, expected } of [
    { protocol: "cdp", expected: "Success" },
    { protocol: "bidi", expected: "TargetGone" }
  ] as const
) {
  it.effect(`settles a guarded Delete that no guard saw go in or blocked as ${expected} over ${protocol}`, () =>
    closingFill({ deleting: protocol }).pipe(
      Effect.tap((result) => Effect.sync(() => assert.strictEqual(result, expected)))
    ))
}
