/** Deterministic terminal header settlement, without browser traffic or elapsed time. */
import { assert, describe, it } from "@effect/vitest"
import {
  Deadline,
  NetworkRequest,
  NetworkResponse,
  type Page,
  type PageNavigation,
  Target,
  type Url,
  type UserContext
} from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const context = "context" as UserContext.Id
const page = "page" as Target.NavigableId
const frame = "frame" as Target.NavigableId
const realm = "worker" as Target.RealmId
const request = (id: number, initiator: NetworkRequest.Initiator) =>
  new NetworkRequest.NetworkRequest({
    hop: `request-${id}.0` as NetworkRequest.HopId,
    method: "GET",
    url: "https://example.com/" as Url.Url,
    headerFields: [],
    headers: Headers.fromInput({ "x-snapshot": "yes" }),
    resourceType: "fetch",
    cause: Option.none(),
    initiator,
    wallTime: 0,
    at: 0 as NetworkRequest.NetworkRequest["at"]
  })

const fulfillment = (body: Uint8Array): Adapter.Fulfillment => ({ _tag: "Fulfill", status: 200, headers: {}, body })

describe("Request header lifetime", () => {
  it.effect("settles an already-retained waiter when the unfinished hop is evicted", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const first = request(0, { _tag: "Unattributed" })
      yield* fold.sink({ _tag: "RequestSent", request: first })
      const retained = Option.getOrThrow(fold.hop(first.hop))
      assert.isFalse(Deferred.isDoneUnsafe(retained.sentKnown))
      for (let i = 1; i <= Fold.maxHops; i++) {
        yield* fold.sink({ _tag: "RequestSent", request: request(i, { _tag: "Unattributed" }) })
      }
      // A new lookup uses the immutable snapshot; a waiter already holds the removed entry.
      assert.isTrue(Option.isNone(fold.hop(first.hop)))
      assert.isTrue(Deferred.isDoneUnsafe(retained.end))
      yield* fold.sink({
        _tag: "RequestFinished",
        hop: first.hop,
        transferBytes: Option.none(),
        bodyBytes: Option.none(),
        requestHeadersBytes: Option.none(),
        responseHeadersBytes: Option.none(),
        at: first.at
      })
      assert.isTrue(Deferred.isDoneUnsafe(retained.sentKnown), "eviction must release the existing header waiter")
    }))

  for (const terminal of ["worker removal", "context removal", "disconnect"] as const) {
    it.effect(`settles page-less worker headers on ${terminal}`, () =>
      Effect.gen(function*() {
        const fold = yield* Fold.make({ release: () => Effect.void })
        yield* fold.context(context, false)
        yield* fold.sink({
          _tag: "RealmAdded",
          realm,
          origin: "https://example.com",
          kind: {
            _tag: "Worker",
            worker: { _tag: "Shared" },
            url: "https://example.com/worker.js" as Url.Url,
            page: Option.none(),
            context: Option.some(context)
          }
        })
        const sent = request(0, { _tag: "Worker", realm, navigable: Option.none() })
        yield* fold.sink({ _tag: "RequestSent", request: sent })
        const otherRealm = "other-worker" as Target.RealmId
        const otherContext = terminal === "worker removal" ? context : "other-context" as UserContext.Id
        yield* fold.context(otherContext, false)
        yield* fold.sink({
          _tag: "RealmAdded",
          realm: otherRealm,
          origin: "https://example.com",
          kind: {
            _tag: "Worker",
            worker: { _tag: "Shared" },
            url: "https://example.com/other.js" as Url.Url,
            page: Option.none(),
            context: Option.some(otherContext)
          }
        })
        const other = request(1, { _tag: "Worker", realm: otherRealm, navigable: Option.none() })
        yield* fold.sink({ _tag: "RequestSent", request: other })
        const unrelated = Option.getOrThrow(fold.hop(other.hop))
        const hop = Option.getOrThrow(fold.hop(sent.hop))
        assert.isTrue(Option.isNone(hop.page))
        assert.strictEqual(Option.getOrThrow(hop.context).id, context)
        assert.isFalse(Deferred.isDoneUnsafe(hop.sentKnown))
        if (terminal === "worker removal") {
          yield* fold.sink({ _tag: "RealmRemoved", realm, reason: new Target.ConnectionLost({}) })
        } else if (terminal === "context removal") {
          yield* fold.sink({ _tag: "UserContextRemoved", context })
        } else {
          yield* fold.loseConnection(new Target.ConnectionLost({}))
          assert.isTrue(Deferred.isDoneUnsafe(hop.end))
        }
        assert.isTrue(Deferred.isDoneUnsafe(hop.sentKnown), "owner loss must release the existing header waiter")
        assert.strictEqual(Deferred.isDoneUnsafe(unrelated.sentKnown), terminal === "disconnect")
        if (terminal !== "disconnect") assert.isFalse(Deferred.isDoneUnsafe(hop.end))
      }))
  }

  it.effect("settles a removed frame's headers while its page remains open", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      yield* fold.sink({
        _tag: "PageAdded",
        page,
        context,
        kind: "tab",
        origin: { _tag: "Created" },
        url: "about:blank" as Url.Url
      })
      yield* fold.sink({ _tag: "FrameAdded", frame, parent: page, page })
      const child = "child" as Target.NavigableId
      yield* fold.sink({ _tag: "FrameAdded", frame: child, parent: frame, page })
      const descendant = request(1, { _tag: "Document", navigable: child, navigation: Option.none() })
      const unrelated = request(2, { _tag: "Document", navigable: page, navigation: Option.none() })
      yield* fold.sink({ _tag: "RequestSent", request: descendant })
      yield* fold.sink({ _tag: "RequestSent", request: unrelated })
      const sent = request(0, { _tag: "Document", navigable: frame, navigation: Option.none() })
      yield* fold.sink({ _tag: "RequestSent", request: sent })
      const hop = Option.getOrThrow(fold.hop(sent.hop))
      assert.strictEqual(Option.getOrThrow(hop.page).id, page)
      yield* fold.sink({
        _tag: "NavigableRemoved",
        navigable: frame,
        reason: new Target.FrameDetached({}),
        evidence: "test"
      })
      assert.isFalse(Deferred.isDoneUnsafe(Option.getOrThrow(fold.page(page)).closed))
      assert.isTrue(Deferred.isDoneUnsafe(hop.sentKnown), "frame loss must release the existing header waiter")
      assert.isTrue(Deferred.isDoneUnsafe(Option.getOrThrow(fold.hop(descendant.hop)).sentKnown))
      assert.isFalse(Deferred.isDoneUnsafe(Option.getOrThrow(fold.hop(unrelated.hop)).sentKnown))
      assert.isFalse(Deferred.isDoneUnsafe(hop.end))
    }))
})

const responseFixture = Effect.gen(function*() {
  const fold = yield* Fold.make({ release: () => Effect.void })
  const entry = yield* fold.context(context, false)
  const target = {} as UserContext.ObservedUserContext
  Handles.registerContext(target, {
    runtime: { model: fold } as unknown as Runtime.Runtime,
    entry,
    grant: Option.none()
  })
  yield* fold.sink({
    _tag: "PageAdded",
    page,
    context,
    kind: "tab",
    origin: { _tag: "Created" },
    url: "about:blank" as Url.Url
  })
  const sent = request(0, { _tag: "Document", navigable: page, navigation: Option.none() })
  yield* fold.sink({ _tag: "RequestSent", request: sent })
  const response = new NetworkResponse.NetworkResponse({
    hop: sent.hop,
    url: sent.url,
    status: 200 as NetworkResponse.StatusCode,
    statusText: "OK",
    httpVersion: Option.none(),
    serverAddress: Option.none(),
    securityDetails: Option.none(),
    headerFields: [],
    headers: Headers.empty,
    servedBy: "network",
    at: sent.at
  })
  return { fold, target, sent, response }
})

describe("Request response lifetime", () => {
  for (const already of [false, true]) {
    it.effect(`reads a response ${already ? "before" : "after"} acquiring the wait`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { fold, target, sent, response } = yield* responseFixture
        if (already) yield* fold.sink({ _tag: "ResponseReceived", response })
        const wait = yield* NetworkRequest.response(target, sent)
        if (!already) yield* fold.sink({ _tag: "ResponseReceived", response })
        assert.deepStrictEqual(yield* wait, Option.some(response))
      })))
  }

  it.effect("waits for arrival and returns none when a request fails without a response", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, target, sent } = yield* responseFixture
      const wait = yield* NetworkRequest.response(target, sent)
      const fiber = yield* wait.pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      assert.isUndefined(fiber.pollUnsafe())
      yield* fold.sink({
        _tag: "RequestFailed",
        requestHeadersBytes: Option.none(),
        responseHeadersBytes: Option.none(),
        hop: sent.hop,
        error: "offline",
        canceled: false,
        at: sent.at
      })
      assert.deepStrictEqual(yield* Fiber.join(fiber), Option.none())
    })))

  it.effect("delivers to an already-running waiter and keeps redirect hops separate", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, target, sent, response } = yield* responseFixture
      const wait = yield* NetworkRequest.response(target, sent)
      const fiber = yield* wait.pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      assert.isUndefined(fiber.pollUnsafe())
      const redirect = new NetworkResponse.NetworkResponse({ ...response, status: 302 as NetworkResponse.StatusCode })
      yield* fold.sink({ _tag: "ResponseReceived", response: redirect })
      yield* fold.sink({
        _tag: "RequestFinished",
        hop: sent.hop,
        transferBytes: Option.none(),
        bodyBytes: Option.none(),
        requestHeadersBytes: Option.none(),
        responseHeadersBytes: Option.none(),
        at: sent.at
      })
      const next = new NetworkRequest.NetworkRequest({ ...sent, hop: "request-0.1" as NetworkRequest.HopId })
      yield* fold.sink({ _tag: "RequestSent", request: next })
      yield* fold.sink({
        _tag: "ResponseReceived",
        response: new NetworkResponse.NetworkResponse({ ...response, hop: next.hop })
      })
      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(fiber)).status, 302)
      assert.strictEqual(Option.getOrThrow(yield* (yield* NetworkRequest.response(target, next))).status, 200)
    })))

  it.effect("keeps a request that failed before its target closed answering none", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, target, sent } = yield* responseFixture
      const wait = yield* NetworkRequest.response(target, sent)
      yield* fold.sink({
        _tag: "RequestFailed",
        requestHeadersBytes: Option.none(),
        responseHeadersBytes: Option.none(),
        hop: sent.hop,
        error: "offline",
        canceled: false,
        at: sent.at
      })
      assert.deepStrictEqual(yield* wait, Option.none())
      yield* fold.sink({ _tag: "UserContextRemoved", context })
      assert.deepStrictEqual(yield* wait, Option.none())
    })))

  it.effect("first waits after failure and closure use the hop outcome rather than browser error text", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, target, sent } = yield* responseFixture
      const wait = yield* NetworkRequest.response(target, sent)
      yield* fold.sink({
        _tag: "RequestFailed",
        requestHeadersBytes: Option.none(),
        responseHeadersBytes: Option.none(),
        hop: sent.hop,
        error: "connection lost",
        canceled: false,
        at: sent.at
      })
      yield* fold.sink({ _tag: "UserContextRemoved", context })
      assert.deepStrictEqual(yield* wait, Option.none())
      assert.deepStrictEqual(yield* wait, Option.none())
    })))

  it.effect("wakes when the target closes before arrival", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, target, sent } = yield* responseFixture
      const wait = yield* NetworkRequest.response(target, sent)
      const fiber = yield* wait.pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      yield* fold.sink({ _tag: "UserContextRemoved", context })
      assert.strictEqual(unavailableWhy(yield* Effect.flip(Fiber.join(fiber))), "targetClosed")
    })))

  for (const running of [false, true]) {
    it.effect(`reports connection loss ${running ? "during" : "before"} waiting as target closure`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { fold, target, sent } = yield* responseFixture
        const wait = yield* NetworkRequest.response(target, sent)
        const fiber = running ? yield* wait.pipe(Effect.forkScoped) : undefined
        if (running) yield* Effect.yieldNow
        yield* fold.loseConnection(new Target.ConnectionLost({}))
        const error = yield* Effect.flip(fiber === undefined ? wait : Fiber.join(fiber))
        assert.strictEqual(unavailableWhy(error), "targetClosed")
      })))
  }

  it.effect("clears retention and wakes a pending wait when its scope closes", () =>
    Effect.scoped(Effect.gen(function*() {
      const { target, sent } = yield* responseFixture
      const scope = yield* Scope.make()
      const wait = yield* NetworkRequest.response(target, sent).pipe(Effect.provideService(Scope.Scope, scope))
      const fiber = yield* wait.pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(unavailableWhy(yield* Effect.flip(Fiber.join(fiber))), "released")
      assert.strictEqual(unavailableWhy(yield* Effect.flip(wait)), "released")
    })))

  it.effect("rejects a request owned by another context", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, sent } = yield* responseFixture
      const entry = yield* fold.context("foreign" as UserContext.Id, false)
      const target = {} as UserContext.ObservedUserContext
      Handles.registerContext(target, {
        runtime: { model: fold } as unknown as Runtime.Runtime,
        entry,
        grant: Option.none()
      })
      assert.strictEqual(
        unavailableWhy(yield* Effect.flip(Effect.asVoid(NetworkRequest.response(target, sent)))),
        "foreignTarget"
      )
    })))

  it.effect("reports eviction both for an acquired hop and a later lookup", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, target, sent } = yield* responseFixture
      const wait = yield* NetworkRequest.response(target, sent)
      for (let i = 1; i <= Fold.maxHops; i++) {
        yield* fold.sink({ _tag: "RequestSent", request: request(i, { _tag: "Unattributed" }) })
      }
      assert.strictEqual(unavailableWhy(yield* Effect.flip(wait)), "evicted")
      assert.strictEqual(
        unavailableWhy(yield* Effect.flip(Effect.asVoid(NetworkRequest.response(target, sent)))),
        "evicted"
      )
    })))

  it.effect("keeps an acquired completed response through index eviction, without retaining its body", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, target, sent, response } = yield* responseFixture
      yield* fold.sink({ _tag: "ResponseReceived", response })
      yield* fold.sink({
        _tag: "RequestFinished",
        hop: sent.hop,
        transferBytes: Option.none(),
        bodyBytes: Option.none(),
        requestHeadersBytes: Option.none(),
        responseHeadersBytes: Option.none(),
        at: sent.at
      })
      const wait = yield* NetworkRequest.response(target, sent)
      for (let i = 1; i <= Fold.maxHops; i++) {
        yield* fold.sink({ _tag: "RequestSent", request: request(i, { _tag: "Unattributed" }) })
      }
      assert.isTrue(Option.isNone(fold.hop(sent.hop)))
      assert.deepStrictEqual(yield* wait, Option.some(response))
      assert.isFalse("body" in Option.getOrThrow(yield* wait))
    })))

  it.effect("rejects another page even within the owning context", () =>
    Effect.scoped(Effect.gen(function*() {
      const { fold, sent } = yield* responseFixture
      const otherPage = "other-page" as Target.NavigableId
      yield* fold.sink({
        _tag: "PageAdded",
        page: otherPage,
        context,
        kind: "tab",
        origin: { _tag: "Created" },
        url: sent.url
      })
      const target = {} as Page.ObservedPage
      Handles.registerPage(target, {
        runtime: { model: fold } as unknown as Runtime.Runtime,
        entry: Option.getOrThrow(fold.page(otherPage)),
        grant: Option.none()
      })
      const error = yield* NetworkRequest.response(target, sent).pipe(Effect.asVoid, Effect.flip)
      assert.strictEqual(unavailableWhy(error), "foreignTarget")
    })))

  it.effect("bounds waits by the operation deadline", () =>
    Effect.scoped(Effect.gen(function*() {
      const { target, sent } = yield* responseFixture
      const wait = yield* NetworkRequest.response(target, sent)
      const error = yield* Effect.flip(wait.pipe(Deadline.within("1 millis")))
      assert(Deadline.isTimeout(error))
      assert.strictEqual(error.phase, "waitingForEvent")
    })))
})

const unavailableWhy = (error: NetworkRequest.RequestError | Deadline.Timeout) => {
  assert.strictEqual(error._tag, "RequestError")
  if (error._tag !== "RequestError") throw error
  assert.strictEqual(error.reason._tag, "ResponseUnavailable")
  if (error.reason._tag !== "ResponseUnavailable") throw error
  return error.reason.why
}

describe("Early fulfilled body lifetime", () => {
  it.effect("withdrawn hops do not evict the body of a still-pending hop", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const pending = request(0, { _tag: "Unattributed" })
      const body = new TextEncoder().encode("still pending")
      yield* fold.sink({ _tag: "HopIssued", hop: pending.hop })
      fold.fulfilled(pending.hop, Option.some(fulfillment(body)))
      for (let id = 1; id <= Fold.maxHops; id++) {
        const abandoned = request(id, { _tag: "Unattributed" })
        yield* fold.sink({ _tag: "HopIssued", hop: abandoned.hop })
        fold.fulfilled(abandoned.hop, Option.some(fulfillment(new Uint8Array([id % 256]))))
        yield* fold.sink({ _tag: "HopWithdrawn", hop: abandoned.hop, targetClosed: true })
      }
      yield* fold.sink({ _tag: "RequestSent", request: pending })
      assert.deepStrictEqual(Option.getOrThrow(fold.hop(pending.hop)).fulfilled, Option.some(fulfillment(body)))
    }))

  it.effect("ignores late fold.fulfilled for unissued or withdrawn hops without evicting pending bodies", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const pending = request(0, { _tag: "Unattributed" })
      const body = new TextEncoder().encode("still pending")
      yield* fold.sink({ _tag: "HopIssued", hop: pending.hop })
      fold.fulfilled(pending.hop, Option.some(fulfillment(body)))
      for (let id = 1; id <= Fold.maxHops + 5; id++) {
        const unissued = request(id, { _tag: "Unattributed" })
        fold.fulfilled(unissued.hop, Option.some(fulfillment(new Uint8Array([1]))))
      }
      for (let id = Fold.maxHops + 6; id <= Fold.maxHops * 2 + 10; id++) {
        const withdrawn = request(id, { _tag: "Unattributed" })
        yield* fold.sink({ _tag: "HopIssued", hop: withdrawn.hop })
        yield* fold.sink({ _tag: "HopWithdrawn", hop: withdrawn.hop, targetClosed: false })
        fold.fulfilled(withdrawn.hop, Option.some(fulfillment(new Uint8Array([2]))))
      }
      const unissuedLater = request(1, { _tag: "Unattributed" })
      yield* fold.sink({ _tag: "RequestSent", request: unissuedLater })
      assert.isTrue(Option.isNone(Option.getOrThrow(fold.hop(unissuedLater.hop)).fulfilled))
      yield* fold.sink({ _tag: "RequestSent", request: pending })
      assert.deepStrictEqual(Option.getOrThrow(fold.hop(pending.hop)).fulfilled, Option.some(fulfillment(body)))
    }))

  it.effect("drops early fulfilled bodies when HopIssued overflows maxHops", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const overflowed = request(0, { _tag: "Unattributed" })
      yield* fold.sink({ _tag: "HopIssued", hop: overflowed.hop })
      fold.fulfilled(overflowed.hop, Option.some(fulfillment(new TextEncoder().encode("dropped"))))
      for (let id = 1; id <= Fold.maxHops; id++) {
        yield* fold.sink({ _tag: "HopIssued", hop: request(id, { _tag: "Unattributed" }).hop })
      }
      assert.isTrue(Option.isNone(fold.issuedHop(overflowed.hop)))
      yield* fold.sink({ _tag: "RequestSent", request: overflowed })
      assert.isTrue(Option.isNone(Option.getOrThrow(fold.hop(overflowed.hop)).fulfilled))
    }))
})

describe("Provisional hop adoption", () => {
  it.effect("transfers early fulfilled/continued state, resolves aliases, and settles issuedHop waiters", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const provisional = "request-provisional.0" as NetworkRequest.HopId
      const navigation = "nav-1" as PageNavigation.Id
      const real = new NetworkRequest.NetworkRequest({
        ...request(1, { _tag: "Document", navigable: page, navigation: Option.some(navigation) }),
        hop: "request-1.1" as NetworkRequest.HopId
      })
      const body = new TextEncoder().encode("before RequestSent")
      const continued = {
        url: "https://example.com/rewritten" as Url.Url,
        method: "POST" as const,
        headers: Option.some({ "x-test": "1" }),
        body: Option.none()
      }
      yield* fold.sink({ _tag: "HopIssued", hop: provisional })
      const issued = Option.getOrThrow(fold.issuedHop(provisional))
      fold.fulfilled(provisional, Option.some(fulfillment(body)))
      yield* fold.continued(provisional, continued)
      yield* fold.sink({ _tag: "RequestSent", request: real, adopted: provisional })

      const settled = yield* Deferred.await(issued)
      assert.strictEqual(settled._tag, "Reported")
      if (settled._tag !== "Reported") return
      const kept = Option.getOrThrow(fold.hop(real.hop))
      assert.strictEqual(settled.hop, kept)
      assert.strictEqual(Option.getOrThrow(fold.hop(provisional)), kept)
      assert.deepStrictEqual(kept.fulfilled, Option.some(fulfillment(body)))
      assert.deepStrictEqual((yield* kept.state.get).continued, Option.some(continued))

      const response = new NetworkResponse.NetworkResponse({
        hop: real.hop,
        url: real.url,
        status: 200 as NetworkResponse.StatusCode,
        statusText: "OK",
        httpVersion: Option.none(),
        serverAddress: Option.none(),
        securityDetails: Option.none(),
        headerFields: [],
        headers: Headers.empty,
        servedBy: "route",
        at: real.at
      })
      yield* fold.sink({ _tag: "ResponseReceived", response })
      assert.deepStrictEqual(fold.response(provisional), Option.some(response))

      // Re-issuing an already-adopted provisional hop is ignored even after the real hop is evicted.
      for (let id = 2; id <= Fold.maxHops + 2; id++) {
        yield* fold.sink({ _tag: "RequestSent", request: request(id, { _tag: "Unattributed" }) })
      }
      assert.isTrue(Option.isNone(fold.hop(real.hop)))
      yield* fold.sink({ _tag: "HopIssued", hop: provisional })
      assert.isTrue(Option.isNone(fold.issuedHop(provisional)))
    }))

  it.effect("keeps a pending route's adopted hop reachable when finished redirects are evicted", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const first = request(0, { _tag: "Unattributed" })
      const provisional = "pause-0.0" as NetworkRequest.HopId
      yield* fold.sink({ _tag: "HopIssued", hop: provisional })
      yield* fold.sink({ _tag: "RequestSent", request: first, adopted: provisional })
      for (let i = 1; i <= Fold.maxHops; i++) {
        const next = request(i, { _tag: "Unattributed" })
        const adopted = `pause-${i}.0` as NetworkRequest.HopId
        yield* fold.sink({ _tag: "HopIssued", hop: adopted })
        yield* fold.sink({ _tag: "RequestSent", request: next, adopted })
        yield* fold.sink({
          _tag: "RequestFinished",
          hop: next.hop,
          transferBytes: Option.none(),
          bodyBytes: Option.none(),
          requestHeadersBytes: Option.none(),
          responseHeadersBytes: Option.none(),
          at: next.at
        })
      }
      const kept = Option.getOrThrow(fold.hop(first.hop))
      const body = Option.some(fulfillment(new TextEncoder().encode("first route")))
      fold.fulfilled(provisional, body)
      assert.deepStrictEqual(kept.fulfilled, body)
    }))

  it.effect("evicts unretained non-response aliases first to keep adopted aliases bounded", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const finish = (hop: NetworkRequest.HopId, at: NetworkRequest.NetworkRequest["at"]) =>
        fold.sink({
          _tag: "RequestFinished",
          hop,
          transferBytes: Option.none(),
          bodyBytes: Option.none(),
          requestHeadersBytes: Option.none(),
          responseHeadersBytes: Option.none(),
          at
        })

      // Hop 0: finished navigation request whose response stays in `responses` after `hops` evicts it.
      const navReq = request(0, {
        _tag: "Document",
        navigable: page,
        navigation: Option.some("nav-0" as PageNavigation.Id)
      })
      const navAlias = "pause-nav.0" as NetworkRequest.HopId
      const navResponse = new NetworkResponse.NetworkResponse({
        hop: navReq.hop,
        url: navReq.url,
        status: 200 as NetworkResponse.StatusCode,
        statusText: "OK",
        httpVersion: Option.none(),
        serverAddress: Option.none(),
        securityDetails: Option.none(),
        headerFields: [],
        headers: Headers.empty,
        servedBy: "network",
        at: navReq.at
      })
      yield* fold.sink({ _tag: "HopIssued", hop: navAlias })
      yield* fold.sink({ _tag: "RequestSent", request: navReq, adopted: navAlias })
      yield* fold.sink({ _tag: "ResponseReceived", response: navResponse })
      yield* finish(navReq.hop, navReq.at)

      // Hop 1: finished non-navigation request absent from `responses` once `hops` evicts it.
      const plainReq = request(1, { _tag: "Unattributed" })
      const plainAlias = "pause-plain.0" as NetworkRequest.HopId
      yield* fold.sink({ _tag: "HopIssued", hop: plainAlias })
      yield* fold.sink({ _tag: "RequestSent", request: plainReq, adopted: plainAlias })
      yield* finish(plainReq.hop, plainReq.at)

      // Hop 2: ordinary unadopted request so both hop 0 and hop 1 leave `hops` by the time `adoptedHops` overflows.
      const unadopted = request(2, { _tag: "Unattributed" })
      yield* fold.sink({ _tag: "RequestSent", request: unadopted })
      yield* finish(unadopted.hop, unadopted.at)

      // Push both hop 0 and hop 1 out of `hops` and overflow `adoptedHops` by 1.
      for (let i = 3; i <= Fold.maxHops + 1; i++) {
        const next = request(i, { _tag: "Unattributed" })
        const adopted = `pause-${i}.0` as NetworkRequest.HopId
        yield* fold.sink({ _tag: "HopIssued", hop: adopted })
        yield* fold.sink({ _tag: "RequestSent", request: next, adopted })
        yield* finish(next.hop, next.at)
      }

      assert.isTrue(Option.isNone(fold.hop(navReq.hop)))
      assert.isTrue(Option.isNone(fold.hop(plainReq.hop)))
      // The alias whose response is still retained in `responses` stays reachable.
      assert.deepStrictEqual(fold.response(navAlias), Option.some(navResponse))
      // The unretained non-response alias was evicted to enforce the `maxHops` bound, so `HopIssued` accepts it again.
      yield* fold.sink({ _tag: "HopIssued", hop: plainAlias })
      assert.isTrue(Option.isSome(fold.issuedHop(plainAlias)))
    }))

  it.effect("routes post-RequestSent fulfilled, rollback, and continued calls through the adopted alias", () =>
    Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const provisional = "request-provisional.0" as NetworkRequest.HopId
      const real = new NetworkRequest.NetworkRequest({
        ...request(1, { _tag: "Unattributed" }),
        hop: "request-1.1" as NetworkRequest.HopId
      })
      const body = new TextEncoder().encode("after RequestSent")
      const continued = {
        url: real.url,
        method: "GET" as const,
        headers: Option.some({ "x-added": "yes" }),
        body: Option.none()
      }
      yield* fold.sink({ _tag: "HopIssued", hop: provisional })
      yield* fold.sink({ _tag: "RequestSent", request: real, adopted: provisional })

      fold.fulfilled(provisional, Option.some(fulfillment(body)))
      assert.deepStrictEqual(Option.getOrThrow(fold.hop(real.hop)).fulfilled, Option.some(fulfillment(body)))
      // Rollback clears the fulfilled body on the real hop.
      fold.fulfilled(provisional, Option.none())
      assert.isTrue(Option.isNone(Option.getOrThrow(fold.hop(real.hop)).fulfilled))

      yield* fold.continued(provisional, continued)
      assert.deepStrictEqual((yield* Option.getOrThrow(fold.hop(real.hop)).state.get).continued, Option.some(continued))

      // Disconnecting clears adopted aliases.
      yield* fold.loseConnection(new Target.ConnectionLost({}))
      assert.isTrue(Option.isNone(fold.hop(provisional)))
    }))
})
