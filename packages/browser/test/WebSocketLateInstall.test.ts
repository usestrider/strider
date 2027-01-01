/** An installation the page answers after `Protocol.CommandTimeout`, on the CDP adapter, which has that limit. */
import { assert, it } from "@effect/vitest"
import { Deadline, Page, type Target } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as CdpAdapter from "../src/internal/cdpAdapter.ts"
import * as Model from "../src/internal/model.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"

const url = "https://example.test/"

/** A page on a CDP connection that answers everything but the first evaluation, which `held` gives to answer. */
const connected = Effect.gen(function*() {
  const browser = yield* makeBrowser
  const sent: Array<Sent> = []
  const held = yield* Deferred.make<Sent>()
  const silent = { removals: false, release: false, duplicate: false }
  const removed = yield* Deferred.make<Target.RealmId>()
  const realm = yield* Deferred.make<Target.RealmId>()
  const answer = (command: Sent, result: object) =>
    browser.receive({ id: command.id, sessionId: command.sessionId, result })
  yield* Effect.gen(function*() {
    while (true) {
      const command = yield* browser.next
      sent.push(command)
      if (command.method === "Runtime.callFunctionOn" && !Deferred.isDoneUnsafe(held)) {
        yield* Deferred.succeed(held, command)
        continue
      }
      if (silent.release && command.method === "Runtime.releaseObject" && command.params?.objectId === "shim") continue
      if (silent.duplicate && command.method === "Runtime.releaseObject" && command.params?.objectId === "next") {
        continue
      }
      if (silent.removals && String(command.params?.functionDeclaration).includes("\"remove\"")) continue
      if (command.method === "Runtime.enable") {
        yield* browser.receive({
          sessionId: command.sessionId,
          method: "Runtime.executionContextCreated",
          params: {
            context: {
              id: 1,
              uniqueId: "main",
              origin: url,
              name: "",
              auxData: { isDefault: true, type: "default", frameId: "T1" }
            }
          }
        })
      }
      yield* answer(
        command,
        command.method === "Browser.getVersion"
          ? {
            protocolVersion: "1.3",
            product: "Chrome/155.0.8059.79",
            revision: "test",
            userAgent: "HeadlessChrome",
            jsVersion: "test"
          }
          : command.method === "Target.getBrowserContexts"
          ? { browserContextIds: [] }
          : command.method === "Page.getFrameTree"
          ? {
            frameTree: {
              frame: { id: "T1", loaderId: "L1", url, securityOrigin: url, mimeType: "text/html" }
            }
          }
          : command.method === "Page.createIsolatedWorld"
          ? { executionContextId: 7 }
          : command.method === "Page.addScriptToEvaluateOnNewDocument"
          ? { identifier: "script" }
          : command.method === "Runtime.evaluate"
          ? { result: { type: "string", value: "complete" } }
          : command.method === "Runtime.callFunctionOn" &&
              String(command.params?.functionDeclaration).includes("old ??")
          ? { result: { type: "object", objectId: "next" } }
          : command.method === "Runtime.callFunctionOn"
          ? { result: { type: "undefined" } }
          : command.method === "Runtime.getIsolateId"
          ? { id: "main" }
          : {}
      )
    }
  }).pipe(Effect.forkScoped)
  const model = yield* Model.make()
  const connection = yield* CdpAdapter.connect(browser.transport, {
    ownership: "attached",
    sink: (fact) =>
      model.sink(fact).pipe(
        Effect.tap(() =>
          fact._tag === "RealmAdded" && fact.kind._tag === "Window"
            ? Deferred.succeed(realm, fact.realm)
            : fact._tag === "RealmRemoved"
            ? Deferred.succeed(removed, fact.realm)
            : Effect.void
        )
      )
  })
  const api = yield* BrowserImpl.make(yield* model.attach(connection))
  yield* browser.receive({
    method: "Target.attachedToTarget",
    params: {
      sessionId: "S1",
      targetInfo: { targetId: "T1", type: "page", title: "", url, attached: true },
      waitingForDebugger: false
    }
  })
  const main = yield* Deferred.await(realm)
  const page = yield* (yield* api.defaultContext.pages)[0]!.control
  return { answer, browser, connection, held, page, realm: main, removed, sent, silent }
})

const short = Effect.provideService(Protocol.CommandTimeout, Duration.millis(100))

it.live("takes a WebSocket route out of a document that answers long after the command timeout", () =>
  Effect.gen(function*() {
    const { answer, held, page, sent } = yield* connected
    const registering = yield* page.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" }).pipe(
      Deadline.within("200 millis"),
      Effect.flip,
      Effect.forkScoped
    )
    const evaluation = yield* Deferred.await(held)
    assert.isTrue(Deadline.isTimeout(yield* Fiber.join(registering)))
    yield* Effect.sleep("300 millis")
    const before = sent.length
    yield* answer(evaluation, { result: { type: "object", objectId: "shim" } })
    yield* Effect.sleep("300 millis")
    const after = sent.slice(before)
    assert.isTrue(
      after.some((command) =>
        command.method === "Runtime.callFunctionOn" &&
        String(command.params?.functionDeclaration).includes("\"remove\"")
      ),
      JSON.stringify(after.map((command) => command.method))
    )
    assert.isTrue(after.some((command) => command.method === "Runtime.releaseObject"))
  }).pipe(short, Effect.scoped))

it.live("stops following a call once its page goes", () =>
  Effect.gen(function*() {
    const { browser, connection, held, realm } = yield* connected
    const call: Adapter.EvaluationCall = {
      functionDeclaration: "() => 1",
      arguments: [],
      awaitPromise: false,
      result: "value",
      userActivation: false
    }
    const following = yield* BoundedAdapter.following(
      connection.evaluate(realm, call),
      "the call into the page",
      yield* Effect.scope
    ).pipe(Effect.forkScoped)
    yield* Deferred.await(held)
    yield* Effect.sleep("300 millis")
    assert.isUndefined(following.pollUnsafe(), "the command timeout ended the call")
    yield* browser.receive({ method: "Target.detachedFromTarget", params: { sessionId: "S1" } })
    assert.isTrue(Exit.isFailure(yield* Fiber.await(following)))
  }).pipe(short, Effect.scoped))

it.live("stops following a call once its realm goes", () =>
  Effect.gen(function*() {
    const { browser, connection, held, realm, removed } = yield* connected
    const call: Adapter.EvaluationCall = {
      functionDeclaration: "() => ({})",
      arguments: [],
      awaitPromise: false,
      result: "handle",
      userActivation: false
    }
    const following = yield* BoundedAdapter.following(
      connection.evaluate(realm, call),
      "the call into the page",
      yield* Effect.scope
    ).pipe(Effect.forkScoped)
    yield* Deferred.await(held)
    yield* browser.receive({
      sessionId: "S1",
      method: "Runtime.executionContextDestroyed",
      params: { executionContextId: 1, executionContextUniqueId: "main" }
    })
    assert.strictEqual(yield* Deferred.await(removed), realm)
    const ended = yield* Fiber.await(following).pipe(Effect.timeout("1 second"))
    assert.isTrue(Exit.isFailure(ended))
  }).pipe(short, Effect.scoped))

it.live("releases the reference of a late take-out the page doesn't answer", () =>
  Effect.gen(function*() {
    const { answer, held, page, sent, silent } = yield* connected
    const registering = yield* page.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" }).pipe(
      Deadline.within("200 millis"),
      Effect.flip,
      Effect.forkScoped
    )
    const evaluation = yield* Deferred.await(held)
    yield* Fiber.join(registering)
    yield* Effect.sleep("300 millis")
    silent.removals = true
    yield* answer(evaluation, { result: { type: "object", objectId: "shim" } })
    yield* Effect.sleep("500 millis")
    assert.isTrue(sent.some((command) => command.method === "Runtime.releaseObject"))
  }).pipe(short, Effect.scoped))

/** A primitive result and a thrown string have no remote object to lose with the context. */
for (const kind of ["result", "exception"] as const) {
  it.live(`keeps a primitive ${kind} when the CDP context ends before the handle call answers`, () =>
    Effect.gen(function*() {
      const { answer, browser, held, page, realm, removed } = yield* connected
      const evaluation = yield* page.evaluateHandleInMainWorld(
        kind === "result" ? () => 42 : () => {
          throw "page failure"
        }
      ).pipe(Effect.forkScoped)
      const command = yield* Deferred.await(held)
      yield* browser.receive({
        sessionId: "S1",
        method: "Runtime.executionContextDestroyed",
        params: { executionContextId: 1, executionContextUniqueId: "main" }
      })
      assert.strictEqual(yield* Deferred.await(removed), realm)
      if (kind === "result") {
        yield* answer(command, { result: { type: "number", value: 42 } })
        assert.strictEqual(String(yield* Fiber.join(evaluation)), `JSHandle(${realm} 42)`)
      } else {
        const exception = { type: "string", value: "page failure" }
        yield* answer(command, {
          result: exception,
          exceptionDetails: { exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0, exception }
        })
        const error = yield* Effect.flip(Fiber.join(evaluation))
        assert(Page.isPageError(error) && error.reason._tag === "EvaluationThrown", String(error))
        assert.strictEqual(error.reason.exception.message, "page failure")
      }
    }).pipe(Effect.scoped))
}

it.live("lets another registration install when the late shim release gets no reply", () =>
  Effect.gen(function*() {
    const { answer, held, page, sent, silent } = yield* connected
    const registering = yield* page.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" }).pipe(
      Deadline.within("200 millis"),
      Effect.flip,
      Effect.forkScoped
    )
    const evaluation = yield* Deferred.await(held)
    assert.isTrue(Deadline.isTimeout(yield* Fiber.join(registering)))
    silent.release = true
    yield* answer(evaluation, { result: { type: "object", objectId: "shim" } })
    yield* Effect.sleep("300 millis")
    const release = sent.find((command) =>
      command.method === "Runtime.releaseObject" && command.params?.objectId === "shim"
    )
    assert.isDefined(release)
    const next = yield* page.observeWebSockets({ implementation: "script" }).pipe(
      Deadline.within("500 millis"),
      Effect.exit,
      Effect.ensuring(answer(release, {}))
    )
    assert.isTrue(Exit.isSuccess(next), String(next))
  }).pipe(short, Effect.scoped))

it.live("lets a third registration install when the release of a second reference gets no reply", () =>
  Effect.gen(function*() {
    const { answer, held, page, sent, silent } = yield* connected
    const registering = yield* page.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" }).pipe(
      Effect.forkScoped
    )
    yield* answer(yield* Deferred.await(held), { result: { type: "object", objectId: "shim" } })
    yield* Fiber.join(registering)
    silent.duplicate = true
    // It joins the document's shim, so the reference it is given is a second one, which it releases
    yield* page.observeWebSockets({ implementation: "script" }).pipe(Effect.forkScoped)
    yield* Effect.sleep("300 millis")
    assert.isTrue(
      sent.some((command) => command.method === "Runtime.releaseObject" && command.params?.objectId === "next")
    )
    const third = yield* page.observeWebSockets({ implementation: "script" }).pipe(
      Deadline.within("500 millis"),
      Effect.exit
    )
    assert.isTrue(Exit.isSuccess(third), String(third))
  }).pipe(short, Effect.scoped))

it.live("keeps a CDP value returned after context destruction with an unlimited operation budget", () =>
  Effect.gen(function*() {
    const { answer, browser, held, page, realm, removed } = yield* connected
    const evaluation = yield* page.evaluateInMainWorld(() => 42).pipe(
      Deadline.within(Infinity),
      Effect.forkScoped
    )
    const command = yield* Deferred.await(held)
    yield* browser.receive({
      sessionId: "S1",
      method: "Runtime.executionContextDestroyed",
      params: { executionContextId: 1, executionContextUniqueId: "main" }
    })
    assert.strictEqual(yield* Deferred.await(removed), realm)
    yield* answer(command, {
      result: { type: "number", value: 42, deepSerializedValue: { type: "number", value: 42 } }
    })
    assert.strictEqual(yield* Fiber.join(evaluation), 42)
  }).pipe(Effect.scoped))
