/** Cooperative dispatch owns its request lifetime, while ordinary dispatch never enters that protocol. */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Expect, Target } from "@usestrider/browser"
import * as Cache from "effect/Cache"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import { TestClock } from "effect/testing"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import type { LocatorImpl } from "../src/internal/locator.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Recorders from "../src/internal/recorders.ts"
import * as Runtime from "../src/internal/runtime.ts"
import * as Urls from "../src/internal/urls.ts"

const request: Engine.CooperativeRequest = {
  op: "expect",
  steps: [{ _tag: "Css", selector: "#ready" }],
  expectation: { _tag: "Visible" },
  cap: 1000
}

type Step = "realm" | "install" | Engine.CooperativeCommand["command"]

const scenario = (
  resumes: ReadonlyArray<Engine.CooperativeResponse> = [],
  afterResume: () => Effect.Effect<void> = () => Effect.void,
  // Awaited before the page answers a step, so a test can leave one unanswered
  answering: (step: Step) => Effect.Effect<void> = () => Effect.void
) => {
  let resumed = 0
  const commands: Array<Engine.CooperativeCommand> = []
  const evaluations: Array<"install" | "run" | "cooperate"> = []
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      realm: () => Effect.as(answering("realm"), Target.RealmId.make("cooperative-realm")),
      evaluate: (_realm, call) =>
        Effect.sync(() => {
          if (call.functionDeclaration === Engine.install) {
            evaluations.push("install")
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          evaluations.push(call.functionDeclaration === Engine.cooperate ? "cooperate" : "run")
          const arg = call.arguments[0]
          assert(arg?._tag === "Value" && arg.value.type === "string")
          const command = JSON.parse(arg.value.value) as Engine.CooperativeCommand
          const ordinary = { _tag: "Expected", passed: true, observed: true, changed: false }
          if (call.functionDeclaration === Engine.cooperate) commands.push(command)
          const response = call.functionDeclaration !== Engine.cooperate ?
            ordinary :
            command.command === "start" ?
            {
              _tag: "Check",
              token: "check-token",
              final: command.final === true || command.request.op === "act" && command.request.apply
            } :
            command.command === "cancel" ?
            { _tag: "Disposed" } :
            resumes[resumed++] ?? (command.command === "resume" && command.decision === "restart"
              ? { _tag: "Restart" }
              : { _tag: "Done", response: ordinary })
          return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
        }).pipe(Effect.tap(() => {
          if (call.functionDeclaration === Engine.install) return answering("install")
          if (call.functionDeclaration !== Engine.cooperate) return Effect.void
          const arg = call.arguments[0]
          assert(arg?._tag === "Value" && arg.value.type === "string")
          const { command } = JSON.parse(arg.value.value) as Engine.CooperativeCommand
          return Effect.andThen(command === "resume" ? afterResume() : Effect.void, answering(command))
        }))
    })))
  )
  return { layer, commands, evaluations }
}

const run = Effect.fnUntraced(function*<E, R>(
  owner: LocatorImpl["owner"],
  hook: (routed: Runtime.Routed, final: boolean) => Effect.Effect<"continue" | "invalidate" | "restart", E, R>,
  current: Engine.CooperativeRequest = request,
  final = false
) {
  const record = yield* Operation.record
  return yield* Runtime.sendCooperative(owner.runtime, owner.page, current, record.id, record.budget.at, hook, {
    final
  })
}, Operation.named("Test.cooperative"))

describe("cooperative runtime", () => {
  it.effect("does not capture input when an applying round is refused before its check", () =>
    Effect.gen(function*() {
      const { layer, commands } = scenario()
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        let captures = 0
        yield* Recorders.register({
          covers: () => true,
          begin: () => ({
            before: Effect.void,
            atInput: Effect.sync(() => {
              captures++
            }),
            end: () => Effect.void
          })
        })
        const action: Engine.CooperativeRequest = {
          op: "act",
          steps: request.steps!,
          cap: 1000,
          apply: true,
          checks: {
            rendered: false,
            visible: true,
            enabled: true,
            editable: false,
            notInert: true,
            inViewport: false,
            stable: 0,
            receivesPointer: false
          },
          action: { _tag: "Focus" }
        }
        const refused = { _tag: "RefusedBeforeCheck" } as const
        const error = yield* run(owner, () => Effect.fail(refused), action, true).pipe(Effect.flip)
        assert.strictEqual(error, refused)
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "cancel"])
        assert.strictEqual(captures, 0, "start/cancel never applied the action")
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("passes typed hook errors unchanged and cancels without resuming", () =>
    Effect.gen(function*() {
      const { layer, commands } = scenario()
      const sentinel = { _tag: "CallbackFailure", fields: { preserved: true } }
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const error = yield* run(owner, () => Effect.fail(sentinel)).pipe(Effect.flip)
        assert.strictEqual(error, sentinel)
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "cancel"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("returns a final restart for a trial without resuming application", () =>
    Effect.gen(function*() {
      const { layer, commands } = scenario()
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const action: Engine.CooperativeRequest = {
          op: "act",
          steps: request.steps!,
          cap: 1000,
          apply: false,
          checks: {
            rendered: false,
            visible: true,
            enabled: true,
            editable: false,
            notInert: true,
            inViewport: false,
            stable: 0,
            receivesPointer: false
          },
          action: { _tag: "Focus" }
        }
        const result = yield* run(
          owner,
          (_routed, final) => {
            assert.isTrue(final)
            return Effect.succeed("restart" as const)
          },
          action,
          true
        )
        assert.deepStrictEqual(result, { _tag: "Restart" })
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "resume"])
        assert.strictEqual(commands[0]!.operation, commands[1]!.operation)
        assert.strictEqual(commands[0]!.document, commands[1]!.document)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("charges hook waiting to the original deadline and cancels on interruption", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      const { layer, commands } = scenario()
      const entered = yield* Deferred.make<void>()
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const pending = yield* run(owner, () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
          .pipe(Deadline.within("100 millis"), Effect.flip, Effect.forkChild)
        yield* Deferred.await(entered)
        yield* TestClock.adjust("100 millis")
        const error = yield* Fiber.join(pending)
        assert.strictEqual(error._tag, "Deadline")
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "finish", "cancel"])
      }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    }))

  /**
   * Runs a round whose page stops answering `stalled`, ended by the handler's own failure or by a 100 ms deadline,
   * and asserts that it ends `after` milliseconds from its start and not one sooner.
   */
  const stalledCleanup = Effect.fnUntraced(function*(
    stalled: ReadonlyArray<Step>,
    end: "handler failure" | "deadline",
    after: number
  ) {
    const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
    const release = yield* Deferred.make<void>()
    const entered = yield* Deferred.make<void>()
    let stalling = false
    const { layer, commands } = scenario(
      [],
      () => Effect.void,
      (step) => stalling && stalled.includes(step) ? Deferred.await(release) : Effect.void
    )
    const sentinel = { _tag: "CallbackFailure" } as const
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const owner = (page.locator("#ready") as LocatorImpl).owner
      const hook = Effect.fnUntraced(function*(routed: Runtime.Routed) {
        // Forgotten, so that the cleanup asks for the engine's realm and installs the engine again
        if (stalled.includes("realm") || stalled.includes("install")) {
          yield* Cache.invalidate(owner.runtime.engineRealms, routed.document)
        }
        stalling = true
        yield* Deferred.succeed(entered, undefined)
        return yield* end === "deadline" ? Effect.never : Effect.fail(sentinel)
      })
      const pending = yield* run(owner, hook).pipe(Deadline.within("100 millis"), Effect.flip, Effect.forkChild)
      yield* Deferred.await(entered)
      yield* TestClock.adjust(after - 1)
      assert.isUndefined(pending.pollUnsafe(), `ended before ${after} ms`)
      yield* TestClock.adjust(1)
      assert.isDefined(pending.pollUnsafe(), `still pending after ${after} ms`)
      const error = yield* Fiber.join(pending)
      if (end === "deadline") assert.strictEqual(error._tag, "Deadline")
      else assert.strictEqual(error, sentinel)
    }).pipe(
      // Answers what was left unanswered, so a failed assertion doesn't leave the cleanup waiting
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(BrowserClock.CurrentClock, clock)
    )
    return commands.map((command) => command.command)
  })

  it.effect("gives an unanswered finish 250 ms past the deadline", () =>
    Effect.gen(function*() {
      const commands = yield* stalledCleanup(["finish"], "deadline", 350)
      assert.deepStrictEqual(commands, ["start", "finish", "cancel"])
    }))

  it.effect("gives an unanswered cancel 250 ms and keeps the handler's error", () =>
    Effect.gen(function*() {
      const commands = yield* stalledCleanup(["cancel"], "handler failure", 250)
      assert.deepStrictEqual(commands, ["start", "cancel"])
    }))

  it.effect("gives finish and cancel 250 ms each when neither is answered", () =>
    Effect.gen(function*() {
      const commands = yield* stalledCleanup(["finish", "cancel"], "deadline", 600)
      assert.deepStrictEqual(commands, ["start", "finish", "cancel"])
    }))

  it.effect("bounds the wait for the engine's realm during cleanup", () =>
    Effect.gen(function*() {
      yield* stalledCleanup(["realm"], "handler failure", 250)
    }))

  it.effect("bounds the wait for the engine's installation during cleanup", () =>
    Effect.gen(function*() {
      yield* stalledCleanup(["install"], "handler failure", 250)
    }))

  it.effect("returns round-expiry observations even when the hook requests restart", () =>
    Effect.gen(function*() {
      const terminal = { _tag: "Expected", passed: false, observed: "actual", changed: true } as const
      const { layer, commands } = scenario([{ _tag: "Done", response: terminal }])
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const result = yield* run(owner, () => Effect.succeed("restart" as const))
        assert(!("_tag" in result))
        assert.deepStrictEqual(result.response, terminal)
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "resume"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("fails explicitly instead of restarting when a continuation answer is unavailable", () =>
    Effect.gen(function*() {
      const { layer, commands } = scenario([
        { _tag: "Disposed" },
        { _tag: "Done", response: { _tag: "Expected", passed: false, observed: "lost", changed: true } }
      ])
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const failure = yield* run(owner, () => Effect.succeed("continue" as const)).pipe(Effect.flip)
        assert.strictEqual(failure._tag, "Reason")
        if (failure._tag === "Reason") {
          assert.strictEqual(failure.reason._tag, "BackendFailure")
          assert.include(failure.reason.message, "unavailable")
        }
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "resume", "cancel"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("reroutes a disposed waiting round only after departure without renewing its budget", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      let depart: Effect.Effect<void> = Effect.void
      let departures = 0
      const { layer, commands } = scenario([{ _tag: "Disposed" }], () => departures++ === 0 ? depart : Effect.void)
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        depart = Effect.andThen(TestClock.adjust("40 millis"), page.goto("https://example.test/next")).pipe(
          Effect.asVoid,
          Effect.orDie
        )
        const answer = yield* run(owner, () => Effect.succeed("continue" as const)).pipe(
          Deadline.within("100 millis")
        )
        assert(!("_tag" in answer))
        const starts = commands.filter((command) => command.command === "start")
        assert.strictEqual(starts.length, 2)
        assert.notStrictEqual(starts[0]!.document, starts[1]!.document)
        assert.notStrictEqual(starts[0]!.session, starts[1]!.session)
        assert.strictEqual(starts[0]!.operation, starts[1]!.operation)
        assert.strictEqual(starts[0]!.budget, 100)
        assert.strictEqual(starts[1]!.budget, 60)
        // Only the new document's continuation can complete; the old token is never replayed.
        const resumes = commands.filter((command) => command.command === "resume")
        assert.strictEqual(resumes.length, 2)
        assert.notStrictEqual(resumes[0]!.document, resumes[1]!.document)
        assert.deepStrictEqual(commands.map((command) => command.command), [
          "start",
          "resume",
          "cancel",
          "start",
          "resume"
        ])
      }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    }))

  it.effect("reroutes an explicit departure before the host receives the document commit", () =>
    Effect.gen(function*() {
      const { layer, commands } = scenario([{ _tag: "Departed" }])
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const answer = yield* run(owner, () => Effect.succeed("continue" as const))
        assert(!("_tag" in answer))
        assert.deepStrictEqual(commands.map((command) => command.command), [
          "start",
          "resume",
          "cancel",
          "start",
          "resume"
        ])
        assert.strictEqual(commands[0]!.operation, commands[3]!.operation)
        assert.notStrictEqual(commands[0]!.session, commands[3]!.session)
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("does not replay a disposed applying action on the same document", () =>
    Effect.gen(function*() {
      const { layer, commands } = scenario([{ _tag: "Disposed" }])
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const failure = yield* run(owner, () => Effect.succeed("continue" as const), {
          op: "act",
          steps: request.steps!,
          cap: 1000,
          apply: true,
          action: { _tag: "Focus" },
          checks: {
            rendered: false,
            visible: true,
            enabled: true,
            editable: false,
            notInert: true,
            inViewport: false,
            stable: 0,
            receivesPointer: false
          }
        }).pipe(Effect.flip)
        assert.strictEqual(failure._tag, "Reason")
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "resume", "cancel"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("collects failed observations after the absolute deadline without checking again", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      const terminal = { _tag: "Expected", passed: false, observed: "actual", changed: true } as const
      const { layer, commands } = scenario([{ _tag: "Done", response: terminal }])
      const entered = yield* Deferred.make<void>()
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const pending = yield* run(owner, () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
          .pipe(Deadline.within("100 millis"), Effect.forkChild)
        yield* Deferred.await(entered)
        yield* TestClock.adjust("100 millis")
        const answer = yield* Fiber.join(pending)
        assert(!("_tag" in answer))
        assert.deepStrictEqual(answer.response, terminal)
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "finish"])
      }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    }))

  it.effect("acknowledges terminal evidence returned to an in-flight resume", () =>
    Effect.gen(function*() {
      const terminal = { _tag: "Expected", passed: false, observed: "actual", changed: true } as const
      const { layer, commands } = scenario([{ _tag: "Done", response: terminal, retained: true }])
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#ready") as LocatorImpl).owner
        const answer = yield* run(owner, () => Effect.succeed("continue" as const))
        assert(!("_tag" in answer))
        assert.deepStrictEqual(answer.response, terminal)
        assert.deepStrictEqual(commands.map((command) => command.command), ["start", "resume", "cancel"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  for (const final of [false, true]) {
    it.effect(`keeps the answer whose acknowledgement the deadline cuts short${final ? ", on a final round" : ""}`, () =>
      Effect.gen(function*() {
        const clock = BrowserClock.fromClock(yield* Clock.Clock)
        const terminal = { _tag: "Expected", passed: false, observed: "actual", changed: true } as const
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { commands, layer } = scenario(
          // The page consumes the retained answer on cancel, but the reply stalls. A later finish finds nothing.
          [{ _tag: "Done", response: terminal, retained: true }, { _tag: "Disposed" }],
          () => Effect.void,
          (step) =>
            step === "cancel"
              ? Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release))
              : Effect.void
        )
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const owner = (page.locator("#ready") as LocatorImpl).owner
          const pending = yield* run(owner, () => Effect.succeed("continue" as const), request, final).pipe(
            Deadline.within("100 millis"),
            Effect.result,
            Effect.forkChild
          )
          yield* Deferred.await(entered)
          yield* TestClock.adjust(99)
          assert.isUndefined(pending.pollUnsafe(), "ended before the deadline")
          yield* TestClock.adjust(1)
          assert.isDefined(pending.pollUnsafe(), "still pending at the deadline")
          const result = yield* Fiber.join(pending)
          assert(result._tag === "Success", "lost the page's answer while acknowledging it")
          assert(!("_tag" in result.success))
          assert.deepStrictEqual(result.success.response, terminal)
          assert.deepStrictEqual(commands.map((command) => command.command), ["start", "resume", "cancel"])
        }).pipe(
          Effect.ensuring(Deferred.succeed(release, undefined)),
          Effect.scoped,
          Effect.provide(layer),
          Effect.provideService(BrowserClock.CurrentClock, clock)
        )
      }))
  }

  it.effect("does no cooperative browser work on ordinary requests", () =>
    Effect.gen(function*() {
      const { layer, commands, evaluations } = scenario()
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const { runtime, page: entry } = (page.locator("#ready") as LocatorImpl).owner
        yield* Effect.gen(function*() {
          const record = yield* Operation.record
          const response = yield* Runtime.send(runtime, entry, request, record.id, record.budget.at)
          assert.strictEqual(response._tag, "Expected")
        }).pipe(Operation.named("Test.ordinary"))
        assert.deepStrictEqual(commands, [])
        assert.deepStrictEqual(evaluations, ["install", "run"])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("accumulates nested frameOrigin in sendRouted and refreshes it on cooperative invalidate", () =>
    Effect.gen(function*() {
      const outerFrame = Target.NavigableId.make("frame-outer")
      const innerFrame = Target.NavigableId.make("frame-inner")
      const outerDoc = Target.DocumentId.make("doc-outer")
      const innerDoc = Target.DocumentId.make("doc-inner")
      const realmToDoc = new Map<Target.RealmId, Target.DocumentId>()
      const sentActs: Array<Extract<Engine.Request, { readonly op: "act" }>> = []
      const commands: Array<Engine.CooperativeCommand> = []
      let outerOrigin = { x: 10.5, y: 2.25 }
      let innerOrigin = { x: 3.25, y: 4.5 }
      let outerViewport: Engine.Clip = { left: 0, top: 0, right: 300, bottom: 200 }
      let innerViewport: Engine.Clip = { left: 5, top: 6, right: 180, bottom: 140 }

      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          createPage: (context) =>
            adapter.createPage(context).pipe(
              Effect.tap((pageId) =>
                Effect.forEach([
                  { _tag: "FrameAdded" as const, frame: outerFrame, parent: pageId, page: pageId },
                  {
                    _tag: "DocumentCommitted" as const,
                    document: outerDoc,
                    navigable: outerFrame,
                    url: Urls.reported("https://example.test/outer"),
                    origin: "https://example.test",
                    name: Option.none(),
                    createdBy: { _tag: "InitialBlank" as const },
                    replaced: Option.none(),
                    evidence: "test: outer frame"
                  },
                  { _tag: "FrameAdded" as const, frame: innerFrame, parent: outerFrame, page: pageId },
                  {
                    _tag: "DocumentCommitted" as const,
                    document: innerDoc,
                    navigable: innerFrame,
                    url: Urls.reported("https://example.test/inner"),
                    origin: "https://example.test",
                    name: Option.none(),
                    createdBy: { _tag: "InitialBlank" as const },
                    replaced: Option.none(),
                    evidence: "test: inner frame"
                  }
                ], sink)
              )
            ),
          realm: (document) =>
            Effect.sync(() => {
              const id = Target.RealmId.make(`realm-${document}`)
              realmToDoc.set(id, document)
              return id
            }),
          contentFrame: (node) =>
            Effect.succeed(
              node.binding === "outer-iframe"
                ? Option.some(outerFrame)
                : node.binding === "inner-iframe"
                ? Option.some(innerFrame)
                : Option.none()
            ),
          evaluate: (realm, call) =>
            Effect.sync(() => {
              const document = realmToDoc.get(realm)!
              if (call.functionDeclaration === Engine.install) {
                return { _tag: "Value", value: { type: "string", value: "installed" } } as const
              }
              const arg = call.arguments[0]
              assert(arg?._tag === "Value" && arg.value.type === "string")
              if (call.functionDeclaration === Engine.element) {
                const binding = document === outerDoc ? "inner-iframe" : "outer-iframe"
                const identity = document === outerDoc ? "id-inner" : "id-outer"
                return {
                  _tag: "Value",
                  value: {
                    type: "array",
                    value: [
                      { type: "node", node: { document, binding } },
                      { type: "string", value: identity },
                      { type: "string", value: "visible" }
                    ]
                  }
                } as const
              }
              const readyResponse: Engine.Response = {
                _tag: "Ready",
                element: "button#go",
                scrolled: false,
                point: { x: 100.5, y: 100.5 },
                draggable: false,
                checked: null,
                fill: null,
                selected: null
              }
              if (call.functionDeclaration === Engine.cooperate) {
                const command = JSON.parse(arg.value.value) as Engine.CooperativeCommand
                commands.push(command)
                const response: Engine.CooperativeResponse = command.command === "start"
                  ? { _tag: "Check", token: "tok-1", final: false }
                  : command.command === "resume"
                  ? { _tag: "Done", response: readyResponse }
                  : { _tag: "Disposed" }
                return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
              }
              const parsed = JSON.parse(arg.value.value) as Engine.Request
              if (parsed.op === "frame") {
                const isInner = document === outerDoc
                const response: Engine.Response = {
                  _tag: "Frame",
                  matrix: isInner
                    ? [1, 0, innerOrigin.x, 0, 1, innerOrigin.y, 0, 0, 1]
                    : [1, 0, outerOrigin.x, 0, 1, outerOrigin.y, 0, 0, 1],
                  viewport: isInner ? innerViewport : outerViewport,
                  scrolled: false,
                  covered: null,
                  scroll: { x: 0, y: 0 },
                  held: true
                }
                return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
              }
              assert(parsed.op === "act")
              sentActs.push(parsed)
              return { _tag: "Value", value: { type: "string", value: JSON.stringify(readyResponse) } } as const
            })
        })))
      )

      const nestedSteps: ReadonlyArray<Engine.Step> = [
        { _tag: "Css", selector: "#outer" },
        { _tag: "Frame" },
        { _tag: "Css", selector: "#inner" },
        { _tag: "Frame" },
        { _tag: "Css", selector: "#go" }
      ]
      const makeAct = (receivesPointer: boolean): Extract<Engine.Request, { readonly op: "act" }> => ({
        op: "act",
        steps: nestedSteps,
        cap: 1000,
        apply: false,
        checks: {
          rendered: false,
          visible: true,
          enabled: true,
          editable: false,
          notInert: true,
          inViewport: true,
          stable: 0,
          receivesPointer
        },
        action: { _tag: "Point", position: { x: 1900, y: 1910 }, guard: false }
      })

      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#go") as LocatorImpl).owner

        yield* Effect.gen(function*() {
          const record = yield* Operation.record
          yield* Runtime.sendRouted(owner.runtime, owner.page, makeAct(true), record.id, record.budget.at)
          yield* Runtime.sendRouted(owner.runtime, owner.page, makeAct(false), record.id, record.budget.at)
        }).pipe(Operation.named("Test.nestedSendRouted"))

        assert.strictEqual(sentActs.length, 2)
        for (const sent of sentActs) {
          assert.deepStrictEqual(sent.clip, innerViewport)
          assert.deepStrictEqual(sent.frameOrigin, { x: 13.75, y: 6.75 })
        }

        const refreshedOuterOrigin = { x: 20.5, y: 12.25 }
        const refreshedInnerOrigin = { x: 7.25, y: 8.5 }
        const refreshedInnerViewport: Engine.Clip = { left: 1, top: 2, right: 160, bottom: 120 }

        yield* run(
          owner,
          () =>
            Effect.sync(() => {
              outerOrigin = refreshedOuterOrigin
              innerOrigin = refreshedInnerOrigin
              outerViewport = { left: 0, top: 0, right: 250, bottom: 180 }
              innerViewport = refreshedInnerViewport
              return "invalidate" as const
            }),
          makeAct(false)
        )

        assert.deepStrictEqual(commands.map((c) => c.command), ["start", "resume"])
        const start = commands[0]!
        const resume = commands[1]!
        assert(start.command === "start" && start.request.op === "act")
        assert.deepStrictEqual(start.request.clip, { left: 5, top: 6, right: 180, bottom: 140 })
        assert.deepStrictEqual(start.request.frameOrigin, { x: 13.75, y: 6.75 })
        assert(resume.command === "resume")
        assert.strictEqual(resume.decision, "invalidate")
        assert.deepStrictEqual(resume.clip, refreshedInnerViewport)
        assert.deepStrictEqual(resume.frameOrigin, { x: 27.75, y: 20.75 })
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  it.effect("prepares only boxed ancestor frames and routes again when one loses its box", () =>
    Effect.gen(function*() {
      const childFrame = Target.NavigableId.make("frame-child")
      const childDoc = Target.DocumentId.make("doc-child")
      const realmToDoc = new Map<Target.RealmId, Target.DocumentId>()
      const frameRequests: Array<Extract<Engine.Request, { readonly op: "frame" }>> = []
      const sentActs: Array<
        Extract<Engine.Request, { readonly op: "act" }> & { readonly frameShown?: Engine.FrameShown }
      > = []
      let hopShown = "hidden"
      let losesBoxInPreparation = false
      const origin = { x: 12, y: 18 }
      const viewport: Engine.Clip = { left: 0, top: 0, right: 200, bottom: 150 }

      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          createPage: (context) =>
            adapter.createPage(context).pipe(
              Effect.tap((pageId) =>
                Effect.forEach([
                  { _tag: "FrameAdded" as const, frame: childFrame, parent: pageId, page: pageId },
                  {
                    _tag: "DocumentCommitted" as const,
                    document: childDoc,
                    navigable: childFrame,
                    url: Urls.reported("https://example.test/child"),
                    origin: "https://example.test",
                    name: Option.none(),
                    createdBy: { _tag: "InitialBlank" as const },
                    replaced: Option.none(),
                    evidence: "test: child frame"
                  }
                ], sink)
              )
            ),
          realm: (document) =>
            Effect.sync(() => {
              const id = Target.RealmId.make(`realm-${document}`)
              realmToDoc.set(id, document)
              return id
            }),
          contentFrame: (node) =>
            Effect.succeed(node.binding === "child-iframe" ? Option.some(childFrame) : Option.none()),
          evaluate: (realm, call) =>
            Effect.sync(() => {
              const document = realmToDoc.get(realm)!
              if (call.functionDeclaration === Engine.install) {
                return { _tag: "Value", value: { type: "string", value: "installed" } } as const
              }
              const arg = call.arguments[0]
              assert(arg?._tag === "Value" && arg.value.type === "string")
              if (call.functionDeclaration === Engine.element) {
                return {
                  _tag: "Value",
                  value: {
                    type: "array",
                    value: [
                      { type: "node", node: { document, binding: "child-iframe" } },
                      { type: "string", value: "id-child" },
                      { type: "string", value: hopShown }
                    ]
                  }
                } as const
              }
              const parsed = JSON.parse(arg.value.value) as Engine.Request & { readonly frameShown?: Engine.FrameShown }
              if (parsed.op === "frame") {
                frameRequests.push(parsed)
                if (losesBoxInPreparation) hopShown = "boxless"
                const response = {
                  _tag: "Frame",
                  matrix: [1, 0, origin.x, 0, 1, origin.y, 0, 0, 1],
                  viewport,
                  scrolled: false,
                  covered: null,
                  scroll: { x: 0, y: 0 },
                  held: true,
                  shown: hopShown
                }
                return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
              }
              assert(parsed.op === "act")
              sentActs.push(parsed)
              const readyResponse: Engine.Response = {
                _tag: "Ready",
                element: "button#go",
                scrolled: false,
                point: { x: 10, y: 10 },
                draggable: false,
                checked: null,
                fill: null,
                selected: null
              }
              return { _tag: "Value", value: { type: "string", value: JSON.stringify(readyResponse) } } as const
            })
        })))
      )

      const makeAct = (visible: boolean): Extract<Engine.Request, { readonly op: "act" }> => ({
        op: "act",
        steps: [
          { _tag: "Css", selector: "iframe" },
          { _tag: "Frame" },
          { _tag: "Css", selector: "#go" }
        ],
        cap: 1000,
        apply: false,
        checks: {
          rendered: visible,
          visible,
          enabled: true,
          editable: false,
          notInert: true,
          inViewport: true,
          stable: 0,
          receivesPointer: true
        },
        action: { _tag: "Point", position: null, guard: false }
      })

      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const locator = page.locator("#go") as LocatorImpl
        const owner = locator.owner

        yield* Effect.gen(function*() {
          const record = yield* Operation.record
          hopShown = "hidden"
          yield* Runtime.sendRouted(owner.runtime, owner.page, makeAct(true), record.id, record.budget.at)
          assert.strictEqual(frameRequests.length, 0)

          hopShown = "rendered"
          yield* Runtime.sendRouted(owner.runtime, owner.page, makeAct(true), record.id, record.budget.at)
          assert.strictEqual(frameRequests.length, 1)
          assert.strictEqual(frameRequests[0]!.visible, true)

          hopShown = "hidden"
          yield* Runtime.sendRouted(owner.runtime, owner.page, makeAct(false), record.id, record.budget.at)
          assert.strictEqual(frameRequests.length, 2)
          assert.strictEqual(frameRequests[1]!.visible, false)

          hopShown = "boxless"
          yield* Runtime.sendRouted(owner.runtime, owner.page, makeAct(false), record.id, record.budget.at)
          assert.strictEqual(frameRequests.length, 2)

          hopShown = "visible"
          losesBoxInPreparation = true
          const rerouted = yield* Runtime.sendRouted(
            owner.runtime,
            owner.page,
            makeAct(false),
            record.id,
            record.budget.at
          )
          assert.strictEqual(frameRequests.length, 3)
          assert.strictEqual(rerouted.routed.hops[0]?.shown, "boxless")

          hopShown = "visible"
          losesBoxInPreparation = false
          const boxed = yield* Runtime.sendRouted(
            owner.runtime,
            owner.page,
            makeAct(false),
            record.id,
            record.budget.at
          )
          hopShown = "boxless"
          assert.deepStrictEqual(
            yield* locator.translate(boxed.routed, { x: 10, y: 10 }, makeAct(false).checks, record.id),
            { _tag: "NotReady", reason: { _tag: "NotVisible" } }
          )
        }).pipe(Operation.named("Test.framePreparation"))

        assert.strictEqual(sentActs.length, 6)
        assert.strictEqual(sentActs[0]!.frameShown, "hidden")
        assert.isUndefined(sentActs[0]!.clip)
        assert.isUndefined(sentActs[0]!.frameOrigin)
        assert.strictEqual(sentActs[1]!.frameShown, "rendered")
        assert.deepStrictEqual(sentActs[1]!.clip, viewport)
        assert.deepStrictEqual(sentActs[1]!.frameOrigin, origin)
        assert.strictEqual(sentActs[2]!.frameShown, "hidden")
        assert.deepStrictEqual(sentActs[2]!.clip, viewport)
        assert.deepStrictEqual(sentActs[2]!.frameOrigin, origin)
        for (const act of sentActs.slice(3, 5)) {
          assert.strictEqual(act.frameShown, "boxless")
          assert.isUndefined(act.clip)
          assert.isUndefined(act.frameOrigin)
        }
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  for (
    const [previous, next, turnsInert] of [
      ["hidden", "visible", false],
      ["boxless", "visible", false],
      ["boxless", "hidden", false],
      ["visible", "visible", true]
    ] as const
  ) {
    const change = turnsInert ? "the iframe turns inert" : `frame visibility changes from ${previous} to ${next}`
    it.effect(`invalidates a cooperative action when ${change}`, () =>
      Effect.gen(function*() {
        const childFrame = Target.NavigableId.make("frame-child")
        const childDoc = Target.DocumentId.make("doc-child")
        const realmToDoc = new Map<Target.RealmId, Target.DocumentId>()
        const frameRequests: Array<Extract<Engine.Request, { readonly op: "frame" }>> = []
        const commands: Array<Engine.CooperativeCommand> = []
        let hopShown: string = previous
        let hopInert = false
        const origin = { x: 24, y: 30 }
        const viewport: Engine.Clip = { left: 0, top: 0, right: 240, bottom: 160 }

        const layer = BrowserImpl.layer((sink) =>
          Fake.connect([], {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
          })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
            ...adapter,
            createPage: (context) =>
              adapter.createPage(context).pipe(
                Effect.tap((pageId) =>
                  Effect.forEach([
                    { _tag: "FrameAdded" as const, frame: childFrame, parent: pageId, page: pageId },
                    {
                      _tag: "DocumentCommitted" as const,
                      document: childDoc,
                      navigable: childFrame,
                      url: Urls.reported("https://example.test/child"),
                      origin: "https://example.test",
                      name: Option.none(),
                      createdBy: { _tag: "InitialBlank" as const },
                      replaced: Option.none(),
                      evidence: "test: child frame"
                    }
                  ], sink)
                )
              ),
            realm: (document) =>
              Effect.sync(() => {
                const id = Target.RealmId.make(`realm-${document}`)
                realmToDoc.set(id, document)
                return id
              }),
            contentFrame: (node) =>
              Effect.succeed(node.binding === "child-iframe" ? Option.some(childFrame) : Option.none()),
            evaluate: (realm, call) =>
              Effect.sync(() => {
                const document = realmToDoc.get(realm)!
                if (call.functionDeclaration === Engine.install) {
                  return { _tag: "Value", value: { type: "string", value: "installed" } } as const
                }
                const arg = call.arguments[0]
                assert(arg?._tag === "Value" && arg.value.type === "string")
                if (call.functionDeclaration === Engine.element) {
                  const lookup = JSON.parse(arg.value.value) as { readonly inert?: boolean }
                  return {
                    _tag: "Value",
                    value: {
                      type: "array",
                      value: [
                        { type: "node", node: { document, binding: "child-iframe" } } as const,
                        { type: "string", value: "id-child" } as const,
                        { type: "string", value: hopShown } as const,
                        ...(lookup.inert !== true ? [] : [
                          hopInert
                            ? { type: "string", value: JSON.stringify({ _tag: "Inert", by: "iframe" }) } as const
                            : { type: "null" } as const
                        ])
                      ]
                    }
                  } as const
                }
                if (call.functionDeclaration === Engine.cooperate) {
                  const command = JSON.parse(arg.value.value) as Engine.CooperativeCommand
                  commands.push(command)
                  const readyResponse: Engine.Response = {
                    _tag: "Ready",
                    element: "button#go",
                    scrolled: false,
                    point: { x: 10, y: 10 },
                    draggable: false,
                    checked: null,
                    fill: null,
                    selected: null
                  }
                  const response: Engine.CooperativeResponse = command.command === "start"
                    ? { _tag: "Check", token: "tok-1", final: false }
                    : command.command === "resume"
                    ? { _tag: "Done", response: readyResponse }
                    : { _tag: "Disposed" }
                  return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
                }
                const parsed = JSON.parse(arg.value.value) as Engine.Request
                assert(parsed.op === "frame")
                frameRequests.push(parsed)
                const response = {
                  _tag: "Frame",
                  matrix: [1, 0, origin.x, 0, 1, origin.y, 0, 0, 1],
                  viewport,
                  scrolled: false,
                  covered: null,
                  scroll: { x: 0, y: 0 },
                  held: true,
                  shown: hopShown
                }
                return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
              })
          })))
        )

        const act: Engine.CooperativeRequest = {
          op: "act",
          steps: [
            { _tag: "Css", selector: "iframe" },
            { _tag: "Frame" },
            { _tag: "Css", selector: "#go" }
          ],
          cap: 1000,
          apply: false,
          checks: {
            rendered: true,
            visible: previous === "hidden",
            enabled: true,
            editable: false,
            notInert: true,
            inViewport: true,
            stable: 0,
            receivesPointer: true
          },
          action: { _tag: "Point", position: null, guard: false }
        }

        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const owner = (page.locator("#go") as LocatorImpl).owner

          yield* run(
            owner,
            () =>
              Effect.sync(() => {
                // Only an iframe that starts shown and not inert is prepared
                assert.strictEqual(frameRequests.length, turnsInert ? 1 : 0)
                hopShown = next
                hopInert = turnsInert
                return "continue" as const
              }),
            act
          )

          assert.deepStrictEqual(commands.map((c) => c.command), ["start", "resume"])
          const start = commands[0]!
          const resume = commands[1]!
          assert(start.command === "start" && start.request.op === "act")
          assert.strictEqual((start.request as { readonly frameShown?: Engine.FrameShown }).frameShown, previous)
          if (!turnsInert) {
            assert.isUndefined(start.request.clip)
            assert.isUndefined(start.request.frameOrigin)
          }
          assert(resume.command === "resume")
          assert.strictEqual(resume.decision, "invalidate")
          assert.strictEqual(resume.frameShown, next)
          assert.strictEqual((resume as { readonly frameInert?: boolean }).frameInert, turnsInert)
          if (turnsInert) {
            // An inert iframe isn't prepared again, so nothing is scrolled into view for it
            assert.isUndefined(resume.clip)
            assert.strictEqual(frameRequests.length, 1)
            return
          }
          assert.deepStrictEqual(resume.clip, viewport)
          assert.deepStrictEqual(resume.frameOrigin, origin)
          assert.strictEqual(frameRequests.length, 1)
          assert.strictEqual(frameRequests[0]!.visible, act.checks.visible)
        }).pipe(Effect.scoped, Effect.provide(layer))
      }))
  }

  it.effect("uses awaitPromise: false for synchronous internal engine calls while keeping Engine.run async", () =>
    Effect.gen(function*() {
      const seen: Array<{ readonly kind: string; readonly awaitPromise: boolean; readonly releaseResult?: boolean }> =
        []
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({
            entries: Fake.capabilities.filter((entry) => entry.name !== "isolatedWorlds")
          })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          realm: (document) => Effect.succeed(Target.RealmId.make(`realm-${document}`)),
          evaluate: (_realm, call) =>
            Effect.sync(() => {
              const release = call.releaseResult
              if (call.functionDeclaration === Engine.install) {
                seen.push({ kind: "install", awaitPromise: call.awaitPromise })
                return { _tag: "Value", value: { type: "string", value: "installed" } } as const
              }
              if (call.functionDeclaration === Engine.element) {
                const arg = call.arguments[0]
                assert(arg?._tag === "Value" && arg.value.type === "string")
                const parsed = JSON.parse(arg.value.value) as { readonly all?: boolean; readonly identify?: boolean }
                seen.push({
                  kind: parsed.all ? "elements" : "elementIn",
                  awaitPromise: call.awaitPromise,
                  ...(release === undefined ? {} : { releaseResult: release })
                })
                const node: Adapter.RemoteValue = {
                  type: "node",
                  node: { document: Target.DocumentId.make("doc-1"), binding: "node-1" }
                }
                if (parsed.all) return { _tag: "Value", value: { type: "array", value: [node] } } as const
                if (parsed.identify) {
                  return {
                    _tag: "Value",
                    value: {
                      type: "array",
                      value: [node, { type: "string", value: "id-1" }, { type: "string", value: "visible" }]
                    }
                  } as const
                }
                return { _tag: "Value", value: node } as const
              }
              if (call.functionDeclaration === Engine.run) {
                seen.push({ kind: "run", awaitPromise: call.awaitPromise })
                const response: Engine.Response = { _tag: "Read", value: "hello" }
                return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
              }
              seen.push({ kind: "titleRead", awaitPromise: call.awaitPromise })
              const title: Engine.Response = { _tag: "Title", title: "Page" }
              return { _tag: "Value", value: { type: "string", value: JSON.stringify(title) } } as const
            })
        })))
      )

      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#go") as LocatorImpl).owner
        const open = yield* Runtime.openState(owner.page, Operation.idNow())
        const doc = open.document.id

        yield* Effect.gen(function*() {
          const record = yield* Operation.record
          const title1 = yield* Runtime.readTitle(owner.runtime, owner.page, doc, record.id)
          assert.deepStrictEqual(title1, Option.some("Page"))

          const title2 = yield* Runtime.sendRouted(
            owner.runtime,
            owner.page,
            { op: "title" },
            record.id,
            record.budget.at
          )
          assert.deepStrictEqual(title2.response, { _tag: "Title", title: "Page" })

          yield* Runtime.elementIn(
            owner.runtime,
            doc,
            [{ _tag: "Css", selector: "iframe" }],
            { scroll: false, identify: true },
            record.id,
            []
          )
          yield* Runtime.elements(
            owner.runtime,
            owner.page,
            [{ _tag: "Css", selector: "div" }],
            record.id,
            record.budget.at
          )
          yield* Runtime.sendRouted(
            owner.runtime,
            owner.page,
            { op: "read", steps: [{ _tag: "Css", selector: "#go" }], read: { _tag: "Text" } },
            record.id,
            record.budget.at
          )
        }).pipe(Operation.named("Test.syncInternalEvaluate"))

        assert.deepStrictEqual(seen, [
          { kind: "titleRead", awaitPromise: false },
          { kind: "titleRead", awaitPromise: false },
          { kind: "install", awaitPromise: false },
          { kind: "elementIn", awaitPromise: false, releaseResult: true },
          { kind: "elements", awaitPromise: false, releaseResult: true },
          { kind: "run", awaitPromise: true }
        ])
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))

  for (
    const scenario of [
      "outer iframe hides",
      "outer iframe hides and cleanup finds the filtered child document gone",
      "inner iframe hides",
      "child alone hides",
      "interrupted",
      "already hidden",
      "top-level child alone hides",
      "outer iframe hides during a visible count",
      "outer iframe shows during a count with a composed hidden filter",
      "outer iframe hides during a count in a visibility-filtered frame",
      "child changes during a visibility-independent count",
      "outer document is reported gone to its visibility watch"
    ] as const
  ) {
    it.effect(`scopes embedding visibility watches when ${scenario}`, () =>
      Effect.gen(function*() {
        const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
        const waiting = yield* Deferred.make<void>()
        const watchesReady = yield* Deferred.make<void>()
        const outerChanged = yield* Deferred.make<void>()
        const innerChanged = yield* Deferred.make<void>()
        const childHidden = yield* Deferred.make<void>()
        const outerFrame = Target.NavigableId.make("outer-frame")
        const innerFrame = Target.NavigableId.make("inner-frame")
        const outerDoc = Target.DocumentId.make("outer-document")
        const innerDoc = Target.DocumentId.make("inner-document")
        const topLevel = scenario === "top-level child alone hides"
        const visibleCount = scenario === "outer iframe hides during a visible count"
        const hiddenCount = scenario === "outer iframe shows during a count with a composed hidden filter"
        const goneOnStop = scenario === "outer iframe hides and cleanup finds the filtered child document gone"
        const filteredFrame = goneOnStop ||
          scenario === "outer iframe hides during a count in a visibility-filtered frame"
        const plainCount = scenario === "child changes during a visibility-independent count"
        const count = visibleCount || hiddenCount || filteredFrame || plainCount
        const goneWatch = scenario === "outer document is reported gone to its visibility watch"
        const initialShown = scenario === "already hidden" || hiddenCount ? "hidden" : "visible"
        const outer = { shown: initialShown, changed: outerChanged }
        const inner = { shown: "visible", changed: innerChanged }
        let mainRealm: Target.RealmId
        let buttonHidden = false
        let lookups = 0
        let bindings = 0
        const checks: Array<{ readonly cap: number; readonly shown?: Engine.FrameShown | undefined }> = []
        const watches: Array<{ readonly realm: Target.RealmId; readonly cap: number }> = []
        const stops: Array<Target.RealmId> = []
        const active = new Map<Target.RealmId, string>()
        const started = clock.now()
        const elapsed = () => (clock.now() - started) / 1e6
        const answer = (response: Engine.Response) =>
          Effect.succeed({ _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const)
        const layer = BrowserImpl.layer((sink) =>
          Fake.connect([], {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
          })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
            ...adapter,
            createPage: (context) =>
              adapter.createPage(context).pipe(
                Effect.tap((page) =>
                  Effect.forEach(
                    [
                      { _tag: "FrameAdded", frame: outerFrame, parent: page, page },
                      {
                        _tag: "DocumentCommitted",
                        document: outerDoc,
                        navigable: outerFrame,
                        url: Urls.reported("https://outer.test/"),
                        origin: "https://outer.test",
                        name: Option.none(),
                        createdBy: { _tag: "InitialBlank" },
                        replaced: Option.none(),
                        evidence: "test: outer frame"
                      },
                      { _tag: "FrameAdded", frame: innerFrame, parent: outerFrame, page },
                      {
                        _tag: "DocumentCommitted",
                        document: innerDoc,
                        navigable: innerFrame,
                        url: Urls.reported("https://inner.test/"),
                        origin: "https://inner.test",
                        name: Option.none(),
                        createdBy: { _tag: "InitialBlank" },
                        replaced: Option.none(),
                        evidence: "test: inner frame"
                      }
                    ] as const,
                    sink
                  )
                )
              ),
            realm: (document) => Effect.succeed(Target.RealmId.make(document)),
            contentFrame: (node) =>
              Effect.sync(() => {
                bindings++
                return Option.some(node.document === outerDoc ? innerFrame : outerFrame)
              }),
            evaluate: Effect.fnUntraced(function*(realm, call) {
              if (call.functionDeclaration === Engine.install) {
                if (realm !== Target.RealmId.make(outerDoc) && realm !== Target.RealmId.make(innerDoc)) {
                  mainRealm = realm
                }
                return { _tag: "Value", value: { type: "string", value: "installed" } } as const
              }
              const iframe = realm === mainRealm ? outer : inner
              const arg = call.arguments[0]
              assert(arg?._tag === "Value" && arg.value.type === "string")
              if (call.functionDeclaration === Engine.element) {
                lookups++
                if (filteredFrame && realm === Target.RealmId.make(outerDoc)) {
                  const lookup = JSON.parse(arg.value.value) as {
                    steps: ReadonlyArray<Engine.Step>
                    frameShown: Engine.FrameShown
                  }
                  assert.isTrue(lookup.steps.some((step) => step._tag === "Filter" && step.visible === true))
                  if (lookup.frameShown === "hidden") return yield* answer({ _tag: "NoMatch" })
                }
                return {
                  _tag: "Value",
                  value: {
                    type: "array",
                    value: [
                      { type: "node", node: { document: Target.DocumentId.make(realm), binding: "iframe" } },
                      { type: "string", value: `iframe-in-${realm}` },
                      { type: "string", value: iframe.shown }
                    ]
                  }
                } as const
              }
              const request = JSON.parse(arg.value.value) as Engine.Request & { frameShown?: Engine.FrameShown }
              if (request.op === "expectStop") {
                assert.strictEqual(active.get(realm), request.token)
                active.delete(realm)
                stops.push(realm)
                // The hidden iframe no longer matches the filter. Only the canceled watch still addresses its document.
                if (goneOnStop && realm === Target.RealmId.make(innerDoc)) {
                  return yield* Effect.fail(
                    Kit.gone({ _tag: "Document", id: innerDoc }, new Target.DocumentReplaced({}))
                  )
                }
                return yield* answer({ _tag: "Expected", passed: false, observed: null, changed: false })
              }
              if (request.op === "frameVisibility") {
                assert.strictEqual(request.identity, `iframe-in-${realm}`)
                assert.strictEqual(request.current, realm === mainRealm ? initialShown : "visible")
                assert.strictEqual(request.frameShown, realm === mainRealm ? undefined : initialShown)
                assert.isString(request.token)
                if (goneWatch && realm === mainRealm) {
                  watches.push({ realm, cap: request.cap })
                  // A real answer takes a turn, which lets the test's clock move
                  yield* Effect.yieldNow
                  return yield* Effect.fail(Kit.gone(
                    { _tag: "Document", id: Target.DocumentId.make(mainRealm) },
                    new Target.DocumentReplaced({})
                  ))
                }
                active.set(realm, request.token!)
                watches.push({ realm, cap: request.cap })
                if (watches.length === 2) yield* Deferred.succeed(watchesReady, undefined)
                const changed = yield* BrowserClock.timeoutOption(request.cap)(Deferred.await(iframe.changed))
                active.delete(realm)
                return yield* answer({ _tag: "FrameVisibility", changed: Option.isSome(changed) })
              }
              assert(request.op === "expect" && request.expectation._tag === (count ? "Count" : "Hidden"))
              if (request.expectation._tag === "Count") assert.strictEqual(request.expectation.count, 0)
              assert.strictEqual(
                realm,
                topLevel
                  ? mainRealm
                  : Target.RealmId.make(filteredFrame && request.frameShown === "hidden" ? outerDoc : innerDoc)
              )
              checks.push({ cap: request.cap, shown: request.frameShown })
              let passed = hiddenCount
                ? request.frameShown === "visible"
                : buttonHidden || (!plainCount && request.frameShown === "hidden")
              if (!passed && request.cap > 0) {
                if (request.token !== undefined) active.set(realm, request.token)
                yield* Deferred.succeed(waiting, undefined)
                const changed = yield* BrowserClock.timeoutOption(request.cap)(Deferred.await(childHidden))
                active.delete(realm)
                passed = Option.isSome(changed)
              }
              return yield* answer({
                _tag: "Expected",
                passed,
                observed: { matches: 1, visible: passed ? 0 : 1 },
                changed: request.cap > 0
              })
            })
          })))
        )

        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const framed = page.frame(page.locator("iframe"))
          const iframe = framed.locator("iframe")
          const child = page.frame(filteredFrame ? iframe.filter({ visible: true }) : iframe)
          const button = topLevel ? page.locator("button") : child.locator("button")
          const check = visibleCount
            ? button.filter({ visible: true }).pipe(Expect.toHaveCount(0))
            : hiddenCount
            ? child.locator("main").locator(child.locator(".missing").or(button.and(button.filter({ visible: false }))))
              .pipe(Expect.toHaveCount(0))
            : plainCount
            ? child.locator("main").locator(child.locator(".missing").or(button)).pipe(Expect.toHaveCount(0))
            : filteredFrame
            ? button.pipe(Expect.toHaveCount(0))
            : button.pipe(Expect.toBeHidden)
          const expectation = yield* check.pipe(Deadline.within("3 seconds"), Effect.map(elapsed), Effect.forkChild)
          if (scenario === "already hidden") {
            assert.strictEqual(yield* Fiber.join(expectation), 0)
            assert.deepStrictEqual(checks, [{ cap: 0, shown: "hidden" }])
            assert.deepStrictEqual(watches, [])
            assert.deepStrictEqual(stops, [])
            return
          }
          yield* Effect.raceFirst(
            Deferred.await(waiting),
            Fiber.join(expectation).pipe(Effect.map(() => assert.fail("assertion passed before anything hid")))
          )
          if (goneWatch) {
            yield* TestClock.adjust("3 seconds")
            const exit = yield* Fiber.await(expectation)
            assert.isTrue(exit._tag === "Failure", "the outer document was never replaced")
            assert.isAtMost(watches.filter((watch) => watch.realm === mainRealm).length, 2, "asked again at once")
            return
          }
          yield* TestClock.adjust("20 millis")
          const embeddingChanged = visibleCount || hiddenCount || filteredFrame || scenario === "outer iframe hides" ||
            scenario === "inner iframe hides"
          const changedShown = hiddenCount ? "visible" : "hidden"
          if (scenario === "interrupted") {
            assert.isTrue(yield* Deferred.isDone(watchesReady))
            yield* Fiber.interrupt(expectation)
          } else {
            if (embeddingChanged) {
              const iframe = scenario === "inner iframe hides" ? inner : outer
              iframe.shown = changedShown
              yield* Deferred.succeed(iframe.changed, undefined)
            } else {
              buttonHidden = true
              yield* Deferred.succeed(childHidden, undefined)
            }
            yield* TestClock.adjust("3 seconds")
            assert.strictEqual(yield* Fiber.join(expectation), 20)
          }

          const parentRealm = Target.RealmId.make(outerDoc)
          const childRealm = Target.RealmId.make(innerDoc)
          const shown = topLevel ? undefined : initialShown
          const expectedChecks: typeof checks = [{ cap: 0, shown }, { cap: 1000, shown }]
          if (embeddingChanged) {
            expectedChecks.push({ cap: filteredFrame ? 100 : 1000, shown: changedShown })
          }
          assert.deepStrictEqual(checks, expectedChecks)
          assert.sameDeepMembers(
            watches,
            topLevel || plainCount ? [] : [
              { realm: mainRealm, cap: 1000 },
              { realm: parentRealm, cap: 1000 }
            ]
          )
          const expectedStops = {
            "outer iframe hides and cleanup finds the filtered child document gone": [parentRealm, childRealm],
            "outer iframe hides": [parentRealm, childRealm],
            "inner iframe hides": [mainRealm, childRealm],
            "child alone hides": [mainRealm, parentRealm],
            "interrupted": [mainRealm, parentRealm, childRealm],
            "top-level child alone hides": [],
            "outer iframe hides during a visible count": [parentRealm, childRealm],
            "outer iframe shows during a count with a composed hidden filter": [parentRealm, childRealm],
            "outer iframe hides during a count in a visibility-filtered frame": [parentRealm, childRealm],
            "child changes during a visibility-independent count": []
          }
          assert.sameMembers(stops, expectedStops[scenario])
          assert.strictEqual(active.size, 0)
          if (plainCount) {
            assert.strictEqual(lookups, 4)
            assert.strictEqual(bindings, 4)
          }
        }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
      }))
  }

  for (const childRepliesFirst of [false, true]) {
    it.effect(
      childRepliesFirst
        ? "rejects a passing visibility-filtered count before the iframe watch replies"
        : "keeps toBeVisible waiting when its iframe hides before the element inside it shows",
      () =>
        Effect.gen(function*() {
          const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
          const waiting = yield* Deferred.make<void>()
          const watching = yield* Deferred.make<void>()
          const iframeHidden = yield* Deferred.make<void>()
          const iframeVisibleAgain = yield* Deferred.make<void>()
          const buttonShown = yield* Deferred.make<void>()
          const frame = Target.NavigableId.make("visible-frame")
          const frameDoc = Target.DocumentId.make("visible-frame-document")
          let iframeShown: Engine.FrameShown = "visible"
          let shownInChild = false
          const checked: Array<{ cap: number; shown: Engine.FrameShown | undefined }> = []
          const watched: Array<{ current: Engine.FrameShown; owned: boolean }> = []
          const stopped: Array<string> = []
          const active = new Map<Target.RealmId, string>()
          let lookups = 0
          let bindings = 0
          const answer = (response: Engine.Response) =>
            Effect.succeed({ _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const)
          const layer = BrowserImpl.layer((sink) =>
            Fake.connect([], {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
            })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
              ...adapter,
              createPage: (context) =>
                adapter.createPage(context).pipe(
                  Effect.tap((page) =>
                    Effect.forEach(
                      [
                        { _tag: "FrameAdded", frame, parent: page, page },
                        {
                          _tag: "DocumentCommitted",
                          document: frameDoc,
                          navigable: frame,
                          url: Urls.reported("https://frame.test/"),
                          origin: "https://frame.test",
                          name: Option.none(),
                          createdBy: { _tag: "InitialBlank" },
                          replaced: Option.none(),
                          evidence: "test: frame"
                        }
                      ] as const,
                      sink
                    )
                  )
                ),
              realm: (document) => Effect.succeed(Target.RealmId.make(document)),
              contentFrame: () =>
                Effect.sync(() => {
                  bindings++
                  return Option.some(frame)
                }),
              evaluate: Effect.fnUntraced(function*(realm, call) {
                if (call.functionDeclaration === Engine.install) {
                  return { _tag: "Value", value: { type: "string", value: "installed" } } as const
                }
                if (call.functionDeclaration === Engine.element) {
                  lookups++
                  return {
                    _tag: "Value",
                    value: {
                      type: "array",
                      value: [
                        { type: "node", node: { document: Target.DocumentId.make(realm), binding: "iframe" } },
                        { type: "string", value: "the-iframe" },
                        { type: "string", value: iframeShown }
                      ]
                    }
                  } as const
                }
                const arg = call.arguments[0]
                assert(arg?._tag === "Value" && arg.value.type === "string")
                const request = JSON.parse(arg.value.value) as Engine.Request & { frameShown?: Engine.FrameShown }
                if (request.op === "expectStop") {
                  assert.strictEqual(active.get(realm), request.token)
                  active.delete(realm)
                  stopped.push(realm === Target.RealmId.make(frameDoc) ? "child" : "iframe")
                  return yield* answer({ _tag: "Expected", passed: false, observed: null, changed: false })
                }
                if (request.op === "frameVisibility") {
                  watched.push({ current: request.current, owned: request.token !== undefined })
                  // The parent document's watch reports the iframe's visibility as the page has it.
                  if (request.current !== iframeShown) return yield* answer({ _tag: "FrameVisibility", changed: true })
                  if (request.token !== undefined) {
                    active.set(realm, request.token)
                    yield* Deferred.succeed(watching, undefined)
                  }
                  const changed = yield* BrowserClock.timeoutOption(request.cap)(
                    Deferred.await(request.current === "visible" ? iframeHidden : iframeVisibleAgain)
                  )
                  active.delete(realm)
                  return yield* answer({ _tag: "FrameVisibility", changed: Option.isSome(changed) })
                }
                assert(
                  request.op === "expect" && request.expectation._tag === (childRepliesFirst ? "Count" : "Visible")
                )
                if (request.expectation._tag === "Count") {
                  assert.strictEqual(request.expectation.count, 1)
                  assert.isTrue(request.steps.some((step) => step._tag === "Filter" && step.visible === true))
                }
                checked.push({ cap: request.cap, shown: request.frameShown })
                // As the child's engine does, the button is judged with the embedding visibility the request carries.
                let shown = shownInChild
                if (!shown && request.frameShown === "visible" && request.cap > 0) {
                  active.set(realm, request.token!)
                  yield* Deferred.succeed(waiting, undefined)
                  shown = Option.isSome(yield* BrowserClock.timeoutOption(request.cap)(Deferred.await(buttonShown)))
                  active.delete(realm)
                }
                const passed = shown && request.frameShown === "visible"
                return yield* answer({
                  _tag: "Expected",
                  passed,
                  observed: { matches: 1, visible: passed ? 1 : 0 },
                  changed: request.cap > 0
                })
              })
            })))
          )

          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const started = clock.now()
            const button = page.frame(page.locator("iframe")).locator("button")
            const check = childRepliesFirst
              ? button.filter({ visible: true }).pipe(Expect.toHaveCount(1))
              : button.pipe(Expect.toBeVisible)
            const expectation = yield* check.pipe(
              Deadline.within("3 seconds"),
              Effect.map(() => (clock.now() - started) / 1e6),
              Effect.forkChild
            )
            yield* Deferred.await(waiting)
            yield* Deferred.await(watching)
            yield* TestClock.adjust("20 millis")
            iframeShown = "hidden"
            if (!childRepliesFirst) yield* Deferred.succeed(iframeHidden, undefined)
            yield* TestClock.adjust("20 millis")
            shownInChild = true
            yield* Deferred.succeed(buttonShown, undefined)
            yield* TestClock.adjust("20 millis")
            assert.isUndefined(expectation.pollUnsafe(), "the assertion passed while its iframe was hidden")
            assert.deepStrictEqual(checked, [
              { cap: 0, shown: "visible" },
              { cap: 1000, shown: "visible" },
              { cap: 0, shown: "hidden" }
            ])
            assert.deepStrictEqual(watched, [{ current: "visible", owned: true }, { current: "hidden", owned: false }])
            assert.deepStrictEqual(stopped, [childRepliesFirst ? "iframe" : "child"])
            iframeShown = "visible"
            yield* Deferred.succeed(iframeVisibleAgain, undefined)
            yield* TestClock.adjust("3 seconds")
            assert.strictEqual(yield* Fiber.join(expectation), 60)
            assert.deepStrictEqual(checked.at(-1), { cap: 1000, shown: "visible" })
            assert.strictEqual(active.size, 0)
            assert.strictEqual(lookups, childRepliesFirst ? 6 : 5)
            assert.strictEqual(bindings, lookups)
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
        })
    )
  }

  it.effect("watches the outermost blocking ancestor hop via frameVisibility instead of waiting inside a hidden iframe", () =>
    Effect.gen(function*() {
      const outerFrame = Target.NavigableId.make("frame-outer")
      const outerDoc = Target.DocumentId.make("doc-outer")
      const innerFrame = Target.NavigableId.make("frame-inner")
      const innerDoc = Target.DocumentId.make("doc-inner")
      const realmToDoc = new Map<Target.RealmId, Target.DocumentId>()

      let outerShown: Engine.FrameShown = "hidden"
      let innerShown: Engine.FrameShown = "hidden"
      let childReply: Engine.Response = {
        _tag: "Expected",
        passed: false,
        observed: { matches: 1, visible: 0 },
        changed: false
      }
      let frameVisResults: Array<{ readonly changed: boolean; readonly onCall?: () => void }> = []
      const childRequests: Array<Record<string, unknown>> = []
      const visibilityRequests: Array<{ readonly doc: Target.DocumentId; readonly req: Record<string, unknown> }> = []

      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          createPage: (context) =>
            adapter.createPage(context).pipe(
              Effect.tap((pageId) =>
                Effect.forEach([
                  { _tag: "FrameAdded" as const, frame: outerFrame, parent: pageId, page: pageId },
                  {
                    _tag: "DocumentCommitted" as const,
                    document: outerDoc,
                    navigable: outerFrame,
                    url: Urls.reported("https://example.test/outer"),
                    origin: "https://example.test",
                    name: Option.none(),
                    createdBy: { _tag: "InitialBlank" as const },
                    replaced: Option.none(),
                    evidence: "test: outer frame"
                  },
                  { _tag: "FrameAdded" as const, frame: innerFrame, parent: outerFrame, page: pageId },
                  {
                    _tag: "DocumentCommitted" as const,
                    document: innerDoc,
                    navigable: innerFrame,
                    url: Urls.reported("https://example.test/inner"),
                    origin: "https://example.test",
                    name: Option.none(),
                    createdBy: { _tag: "InitialBlank" as const },
                    replaced: Option.none(),
                    evidence: "test: inner frame"
                  }
                ], (fact) => sink(fact))
              )
            ),
          realm: (document) =>
            Effect.sync(() => {
              const id = Target.RealmId.make(`realm-${document}`)
              realmToDoc.set(id, document)
              return id
            }),
          contentFrame: (node) =>
            Effect.succeed(
              node.binding === "outer-iframe"
                ? Option.some(outerFrame)
                : node.binding === "inner-iframe"
                ? Option.some(innerFrame)
                : Option.none()
            ),
          evaluate: (realm, call) =>
            Effect.sync(() => {
              const doc = realmToDoc.get(realm)!
              if (call.functionDeclaration === Engine.install) {
                return { _tag: "Value", value: { type: "string", value: "installed" } } as const
              }
              const arg = call.arguments[0]
              assert(arg?._tag === "Value" && arg.value.type === "string")
              if (call.functionDeclaration === Engine.element) {
                const isOuterDoc = doc === outerDoc
                return {
                  _tag: "Value",
                  value: {
                    type: "array",
                    value: [
                      { type: "node", node: { document: doc, binding: isOuterDoc ? "inner-iframe" : "outer-iframe" } },
                      { type: "string", value: isOuterDoc ? "id-inner" : "id-outer" },
                      { type: "string", value: isOuterDoc ? innerShown : outerShown }
                    ]
                  }
                } as const
              }
              const parsed = JSON.parse(arg.value.value) as Record<string, unknown>
              if (parsed.op === "frameVisibility") {
                visibilityRequests.push({ doc, req: parsed })
                const next = frameVisResults.shift() ?? { changed: false }
                next.onCall?.()
                return {
                  _tag: "Value",
                  value: { type: "string", value: JSON.stringify({ _tag: "FrameVisibility", changed: next.changed }) }
                } as const
              }
              if (parsed.op === "frame") {
                const response: Engine.Response = {
                  _tag: "Frame",
                  matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                  viewport: { left: 0, top: 0, right: 200, bottom: 200 },
                  scrolled: false,
                  covered: null,
                  scroll: { x: 0, y: 0 },
                  held: true,
                  shown: doc === outerDoc ? innerShown : outerShown
                }
                return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
              }
              childRequests.push(parsed)
              const passed = parsed.frameShown === "visible" && parsed.op === "expect"
              const ready = parsed.frameShown !== "hidden" && parsed.frameShown !== "boxless" && parsed.op === "act"
              const response: Engine.Response = passed
                ? { _tag: "Expected", passed: true, observed: { matches: 1, visible: 1 }, changed: false }
                : ready
                ? {
                  _tag: "Ready",
                  element: "button#go",
                  scrolled: false,
                  point: { x: 10, y: 10 },
                  draggable: false,
                  checked: null,
                  fill: null,
                  selected: null
                }
                : childReply
              return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
            })
        })))
      )

      const singleFrameSteps: ReadonlyArray<Engine.Step> = [
        { _tag: "Css", selector: "iframe#outer" },
        { _tag: "Frame" },
        { _tag: "Css", selector: "#go" }
      ]
      const filteredSteps: ReadonlyArray<Engine.Step> = [
        { _tag: "Css", selector: "iframe#outer" },
        { _tag: "Frame" },
        { _tag: "Css", selector: "#go" },
        { _tag: "Filter", hasText: null, hasNotText: null, has: null, hasNot: null, visible: true }
      ]
      const nestedSteps: ReadonlyArray<Engine.Step> = [
        { _tag: "Css", selector: "iframe#outer" },
        { _tag: "Frame" },
        { _tag: "Css", selector: "iframe#inner" },
        { _tag: "Frame" },
        { _tag: "Css", selector: "#go" }
      ]
      const makeAct = (
        steps: ReadonlyArray<Engine.Step>,
        visible: boolean
      ): Extract<Engine.Request, { readonly op: "act" }> => ({
        op: "act",
        steps,
        cap: 1000,
        apply: false,
        checks: {
          rendered: visible,
          visible,
          enabled: true,
          editable: false,
          notInert: true,
          inViewport: true,
          stable: 0,
          receivesPointer: true
        },
        action: { _tag: "Point", position: null, guard: false }
      })

      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const owner = (page.locator("#go") as LocatorImpl).owner
        const topDoc = (yield* Runtime.openState(owner.page, Operation.idNow())).document.id

        yield* Effect.gen(function*() {
          const record = yield* Operation.record

          // 1. Expect Visible on hidden hop: child cap: 0 -> ancestor frameVisibility -> immediate re-route on changed: true
          childRequests.length = 0
          visibilityRequests.length = 0
          outerShown = "hidden"
          childReply = { _tag: "Expected", passed: false, observed: { matches: 1, visible: 0 }, changed: false }
          frameVisResults = [{
            changed: true,
            onCall: () => {
              outerShown = "visible"
            }
          }]
          const res1 = yield* Runtime.sendRouted(
            owner.runtime,
            owner.page,
            { op: "expect", steps: singleFrameSteps, expectation: { _tag: "Visible" }, cap: 1000 },
            record.id,
            record.budget.at
          )
          assert.deepStrictEqual(res1.response, {
            _tag: "Expected",
            passed: true,
            observed: { matches: 1, visible: 1 },
            changed: false
          })
          assert.strictEqual(childRequests.length, 2)
          assert.strictEqual(childRequests[0]!.cap, 0)
          assert.strictEqual(childRequests[0]!.frameShown, "hidden")
          assert.strictEqual(childRequests[1]!.frameShown, "visible")
          assert.strictEqual(visibilityRequests.length, 1)
          assert.strictEqual(visibilityRequests[0]!.doc, topDoc)
          assert.strictEqual(visibilityRequests[0]!.req.current, "hidden")
          assert.strictEqual(visibilityRequests[0]!.req.identity, "id-outer")
          assert.isAbove(visibilityRequests[0]!.req.cap as number, 0)

          // 2. Expect positive (Attached) with Filter { visible: true } on rendered (opacity: 0) hop
          childRequests.length = 0
          visibilityRequests.length = 0
          outerShown = "rendered"
          childReply = { _tag: "Expected", passed: false, observed: { matches: 0 }, changed: false }
          frameVisResults = [{
            changed: true,
            onCall: () => {
              outerShown = "visible"
            }
          }]
          const res2 = yield* Runtime.sendRouted(
            owner.runtime,
            owner.page,
            { op: "expect", steps: filteredSteps, expectation: { _tag: "Attached" }, cap: 1000 },
            record.id,
            record.budget.at
          )
          assert.strictEqual(res2.response._tag, "Expected")
          assert.strictEqual(childRequests[0]!.cap, 0)
          assert.strictEqual(visibilityRequests.length, 1)
          assert.strictEqual(visibilityRequests[0]!.req.current, "rendered")

          // 3. An unchanged blocker returns the child's immediate diagnostic.
          childReply = {
            _tag: "NotReady",
            reason: { _tag: "NotVisible" },
            history: [{ _tag: "NotVisible" }],
            scrolled: false,
            checked: true
          }
          for (const [shown, visible] of [["hidden", true], ["boxless", true], ["boxless", false]] as const) {
            childRequests.length = 0
            visibilityRequests.length = 0
            outerShown = shown
            frameVisResults = [{ changed: false }]
            const res3 = yield* Runtime.sendRouted(
              owner.runtime,
              owner.page,
              makeAct(singleFrameSteps, visible),
              record.id,
              record.budget.at
            )
            assert.deepStrictEqual(res3.response, childReply)
            assert.strictEqual(childRequests.length, 1)
            assert.strictEqual(childRequests[0]!.cap, 0)
            assert.strictEqual(childRequests[0]!.diagnoseBlockedFrame, true)
            assert.strictEqual(visibilityRequests.length, 1)
            assert.strictEqual(visibilityRequests[0]!.req.current, shown)
          }

          // 4. Skips frameVisibility on Final, InvalidSelector, StaleRef, and under-permit (!waitForNavigation)
          for (
            const terminal of [
              { _tag: "Final", final: { _tag: "NotEditable", element: "div" } } as Engine.Response,
              { _tag: "InvalidSelector", selector: "[[", message: "bad" } as Engine.Response,
              { _tag: "StaleRef", why: "Detached" } as Engine.Response
            ]
          ) {
            childRequests.length = 0
            visibilityRequests.length = 0
            outerShown = "hidden"
            childReply = terminal
            const res = yield* Runtime.sendRouted(
              owner.runtime,
              owner.page,
              makeAct(singleFrameSteps, true),
              record.id,
              record.budget.at
            )
            assert.deepStrictEqual(res.response, terminal)
            assert.strictEqual(childRequests[0]!.cap, 0)
            assert.strictEqual(visibilityRequests.length, 0)
          }

          // Under permit (sendAction final = true => waitForNavigation = false): returns NotReady immediately without frameVisibility
          childRequests.length = 0
          visibilityRequests.length = 0
          outerShown = "hidden"
          childReply = {
            _tag: "NotReady",
            reason: { _tag: "NotVisible" },
            history: [{ _tag: "NotVisible" }],
            scrolled: false,
            checked: true
          }
          const permitRes = yield* Runtime.sendAction(
            owner.runtime,
            owner.page,
            makeAct(singleFrameSteps, true),
            record.id,
            record.budget.at,
            true
          )
          assert(!("_tag" in permitRes))
          assert.deepStrictEqual(permitRes.response, childReply)
          assert.strictEqual(childRequests[0]!.cap, 0)
          assert.strictEqual(visibilityRequests.length, 0)

          // 5. Nested hidden iframes: watches outermost blocking hop (topDoc) first, then inner (outerDoc)
          childRequests.length = 0
          visibilityRequests.length = 0
          outerShown = "hidden"
          innerShown = "hidden"
          childReply = { _tag: "Expected", passed: false, observed: { matches: 1, visible: 0 }, changed: false }
          frameVisResults = [
            {
              changed: true,
              onCall: () => {
                outerShown = "visible"
              }
            },
            {
              changed: true,
              onCall: () => {
                innerShown = "visible"
              }
            }
          ]
          const nestedRes = yield* Runtime.sendRouted(
            owner.runtime,
            owner.page,
            { op: "expect", steps: nestedSteps, expectation: { _tag: "Visible" }, cap: 1000 },
            record.id,
            record.budget.at
          )
          assert.deepStrictEqual(nestedRes.response, {
            _tag: "Expected",
            passed: true,
            observed: { matches: 1, visible: 1 },
            changed: false
          })
          assert.strictEqual(visibilityRequests.length, 2)
          assert.strictEqual(visibilityRequests[0]!.doc, topDoc)
          assert.strictEqual(visibilityRequests[0]!.req.identity, "id-outer")
          assert.strictEqual(visibilityRequests[0]!.req.current, "hidden")
          assert.strictEqual(visibilityRequests[1]!.doc, outerDoc)
          assert.strictEqual(visibilityRequests[1]!.req.identity, "id-inner")
          assert.strictEqual(visibilityRequests[1]!.req.current, "hidden")
          assert.strictEqual(visibilityRequests[1]!.req.frameShown, "visible")
        }).pipe(Operation.named("Test.frameVisibilityWatch"))
      }).pipe(Effect.scoped, Effect.provide(layer))
    }))
})
