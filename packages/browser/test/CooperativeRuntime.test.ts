/** Cooperative dispatch owns its request lifetime, while ordinary dispatch never enters that protocol. */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Target } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import { TestClock } from "effect/testing"
import type * as Adapter from "../src/internal/adapter.ts"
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

const scenario = (
  resumes: ReadonlyArray<Engine.CooperativeResponse> = [],
  afterResume: () => Effect.Effect<void> = () => Effect.void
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
      realm: () => Effect.succeed(Target.RealmId.make("cooperative-realm")),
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
          if (call.functionDeclaration !== Engine.cooperate) return Effect.void
          const arg = call.arguments[0]
          assert(arg?._tag === "Value" && arg.value.type === "string")
          return JSON.parse(arg.value.value).command === "resume" ? afterResume() : Effect.void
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
                  origin: isInner ? innerOrigin : outerOrigin,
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
                  origin,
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

  for (const [previous, next] of [["hidden", "visible"], ["boxless", "visible"], ["boxless", "hidden"]] as const) {
    it.effect(`invalidates a cooperative action when frame visibility changes from ${previous} to ${next}`, () =>
      Effect.gen(function*() {
        const childFrame = Target.NavigableId.make("frame-child")
        const childDoc = Target.DocumentId.make("doc-child")
        const realmToDoc = new Map<Target.RealmId, Target.DocumentId>()
        const frameRequests: Array<Extract<Engine.Request, { readonly op: "frame" }>> = []
        const commands: Array<Engine.CooperativeCommand> = []
        let hopShown: string = previous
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
                  origin,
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
                assert.strictEqual(frameRequests.length, 0)
                hopShown = next
                return "continue" as const
              }),
            act
          )

          assert.deepStrictEqual(commands.map((c) => c.command), ["start", "resume"])
          const start = commands[0]!
          const resume = commands[1]!
          assert(start.command === "start" && start.request.op === "act")
          assert.strictEqual((start.request as { readonly frameShown?: Engine.FrameShown }).frameShown, previous)
          assert.isUndefined(start.request.clip)
          assert.isUndefined(start.request.frameOrigin)
          assert(resume.command === "resume")
          assert.strictEqual(resume.decision, "invalidate")
          assert.strictEqual(resume.frameShown, next)
          assert.deepStrictEqual(resume.clip, viewport)
          assert.deepStrictEqual(resume.frameOrigin, origin)
          assert.strictEqual(frameRequests.length, 1)
          assert.strictEqual(frameRequests[0]!.visible, act.checks.visible)
        }).pipe(Effect.scoped, Effect.provide(layer))
      }))
  }
})
