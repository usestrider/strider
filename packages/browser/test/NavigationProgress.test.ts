/** How far a navigation got, as the model keeps it, and the hint a navigation's timeout gives for each stage. */
import { assert, describe, it } from "@effect/vitest"
import {
  type MonotonicInstant,
  NetworkRequest,
  NetworkResponse,
  type PageNavigation,
  Target,
  type Url,
  type UserContext
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fold from "../src/internal/fold.ts"
import type * as Model from "../src/internal/model.ts"
import * as PageImpl from "../src/internal/page.ts"
import * as UrlPattern from "../src/internal/urlPattern.ts"

const page = "page" as Target.NavigableId
const navigation = "navigation" as PageNavigation.Id
const ms = (millis: number) => (millis * 1e6) as MonotonicInstant.MonotonicInstant

let time = ms(0)
const clock: BrowserClock.BrowserClock = { now: () => time, sleep: () => Effect.void }

const request = (hop: string, url: string, of: Option.Option<PageNavigation.Id> = Option.some(navigation)) =>
  new NetworkRequest.NetworkRequest({
    hop: hop as NetworkRequest.HopId,
    method: "GET",
    url: url as Url.Url,
    headerFields: [],
    headers: Headers.empty,
    resourceType: "document",
    cause: Option.none(),
    initiator: { _tag: "Document", navigable: page, navigation: of },
    wallTime: 0,
    at: 0 as NetworkRequest.NetworkRequest["at"]
  })

const response = (hop: string, url: string, status: number) =>
  new NetworkResponse.NetworkResponse({
    hop: hop as NetworkRequest.HopId,
    url: url as Url.Url,
    status: status as NetworkResponse.StatusCode,
    statusText: "",
    httpVersion: Option.none(),
    serverAddress: Option.none(),
    securityDetails: Option.none(),
    headerFields: [],
    headers: Headers.empty,
    servedBy: "network",
    at: 0 as NetworkResponse.NetworkResponse["at"]
  })

const setup = Effect.gen(function*() {
  time = ms(0)
  const fold = yield* Fold.make({ release: () => Effect.void })
  yield* fold.sink({
    _tag: "PageAdded",
    page,
    context: "context" as UserContext.Id,
    kind: "tab",
    origin: { _tag: "Created" },
    url: "about:blank" as Url.Url
  })
  return fold
}).pipe(Effect.provideService(BrowserClock.CurrentClock, clock))

const progress = (fold: Fold.Fold) => Option.getOrThrow(fold.progress(navigation))

describe("a navigation's progress", () => {
  it.effect("keeps its start, its latest request, a pause and the route asked, and the response's status", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      assert.isTrue(Option.isNone(fold.progress(navigation)))
      yield* fold.sink({
        _tag: "NavigationStarted",
        navigation,
        navigable: page,
        url: "https://example.com/a" as Url.Url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      assert.deepStrictEqual(progress(fold).started, Option.some("https://example.com/a" as Url.Url))
      assert.isTrue(Option.isNone(progress(fold).request))
      time = ms(100)
      yield* fold.sink({ _tag: "RequestSent", request: request("a.0", "https://example.com/a") })
      assert.deepStrictEqual(progress(fold).request, Option.some({ url: "https://example.com/a", sent: ms(100) }))
      // A request of another navigation, or of none, isn't this one's
      yield* fold.sink({ _tag: "RequestSent", request: request("b.0", "https://example.com/b", Option.none()) })
      assert.strictEqual(Option.getOrThrow(progress(fold).request).url, "https://example.com/a")
      // A redirect's next hop replaces the request, and is the one paused
      yield* fold.sink({ _tag: "ResponseReceived", response: response("a.0", "https://example.com/a", 302) })
      assert.deepStrictEqual(progress(fold).status, Option.some(302))
      time = ms(200)
      const obligation = "paused" as Adapter.ObligationId
      yield* fold.sink({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "PausedRequest",
          phase: "request",
          response: Option.none(),
          challenge: Option.none(),
          request: request("a.1", "https://example.com/c")
        }
      })
      assert.deepStrictEqual(progress(fold).request, Option.some({ url: "https://example.com/c", sent: ms(200) }))
      assert.isTrue(Option.isNone(progress(fold).status))
      assert.deepStrictEqual(progress(fold).paused, Option.some({ route: Option.none() }))
      const pattern = UrlPattern.snapshot("**/c")
      fold.routeAsked(obligation, Option.some(pattern))
      assert.deepStrictEqual(progress(fold).paused, Option.some({ route: Option.some(pattern) }))
      fold.routeAsked(obligation, Option.none())
      assert.deepStrictEqual(progress(fold).paused, Option.some({ route: Option.none() }))
      fold.requestDecided(obligation)
      assert.isTrue(Option.isNone(progress(fold).paused))
      // The paused hop's own request event, which can come after its pause, keeps when it was first seen
      time = ms(300)
      yield* fold.sink({ _tag: "RequestSent", request: request("a.1", "https://example.com/c") })
      assert.deepStrictEqual(progress(fold).request, Option.some({ url: "https://example.com/c", sent: ms(200) }))
      yield* fold.sink({ _tag: "ResponseReceived", response: response("a.1", "https://example.com/c", 200) })
      assert.deepStrictEqual(progress(fold).status, Option.some(200))
      yield* fold.forget(navigation)
      assert.isTrue(Option.isNone(fold.progress(navigation)))
    }))
})

describe("a navigable's latest navigation", () => {
  it.effect("is the latest a request, a pause or a start named in it, until it goes", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      assert.isTrue(Option.isNone(fold.latestNavigation(page)))
      // A request can name its navigation before the browser reports the navigation's start
      yield* fold.sink({ _tag: "RequestSent", request: request("a.0", "https://example.com/a") })
      assert.deepStrictEqual(fold.latestNavigation(page), Option.some(navigation))
      const next = "next" as PageNavigation.Id
      yield* fold.sink({
        _tag: "NavigationStarted",
        navigation: next,
        navigable: page,
        url: "https://example.com/b" as Url.Url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      assert.deepStrictEqual(fold.latestNavigation(page), Option.some(next))
      yield* fold.sink({
        _tag: "NavigableRemoved",
        navigable: page,
        reason: new Target.PageClosed({ by: "command" }),
        evidence: "test"
      })
      assert.isTrue(Option.isNone(fold.latestNavigation(page)))
    }).pipe(Effect.provideService(BrowserClock.CurrentClock, clock)))
})

describe("a navigation's timeout hint", () => {
  const at = (stages: Partial<Model.NavigationProgress>): Option.Option<Model.NavigationProgress> =>
    Option.some({
      started: Option.none(),
      request: Option.none(),
      paused: Option.none(),
      status: Option.none(),
      ...stages
    })
  const url = "https://example.com/secret?token=1"
  const sent = { request: Option.some({ url, sent: ms(250) }) }
  const hint = (progress: Option.Option<Model.NavigationProgress>) => ({
    local: PageImpl.navigationHint(progress, ms(1500), "local"),
    strict: PageImpl.navigationHint(progress, ms(1500), "strict")
  })

  it("says the browser reported nothing", () => {
    const nothing = "The browser reported nothing of the navigation before the deadline: no start, request or failure"
    assert.deepStrictEqual(hint(Option.none()), { local: nothing, strict: nothing })
    assert.deepStrictEqual(hint(at({})), { local: nothing, strict: nothing })
  })

  it("says it started and sent no request", () => {
    assert.deepStrictEqual(hint(at({ started: Option.some(url as Url.Url) })), {
      local: `The navigation to "${url}" started, but sent no request before the deadline`,
      strict:
        `The navigation to "https://example.com/secret?token=REDACTED" started, but sent no request before the deadline`
    })
  })

  it("says its request was sent, how long before the deadline, and had no response", () => {
    assert.deepStrictEqual(hint(at({ started: Option.some(url as Url.Url), ...sent })), {
      local: `The navigation's request to "${url}" was sent 1250 ms before the deadline, and no response came`,
      strict:
        `The navigation's request to "https://example.com/secret?token=REDACTED" was sent 1250 ms before the deadline, and no response came`
    })
  })

  it("says its request is paused, and by which route", () => {
    assert.deepStrictEqual(hint(at({ ...sent, paused: Option.some({ route: Option.none() }) })), {
      local: `The navigation's request to "${url}" was paused, and no route was asked about it by the deadline`,
      strict:
        `The navigation's request to "https://example.com/secret?token=REDACTED" was paused, and no route was asked about it by the deadline`
    })
    const route = Option.some(UrlPattern.snapshot(/secret/))
    assert.deepStrictEqual(hint(at({ ...sent, paused: Option.some({ route }), status: Option.some(200) })), {
      local:
        `The navigation's request to "${url}" was paused, and the route for /secret/ hadn't decided it by the deadline`,
      strict:
        `The navigation's request to "https://example.com/secret?token=REDACTED" was paused, and the route for REDACTED hadn't decided it by the deadline`
    })
  })

  it("says its request was answered and no document committed", () => {
    assert.deepStrictEqual(hint(at({ ...sent, status: Option.some(401) })), {
      local:
        `The navigation's request to "${url}" was answered with 401, but no document committed before the deadline`,
      strict:
        `The navigation's request to "https://example.com/secret?token=REDACTED" was answered with 401, but no document committed before the deadline`
    })
  })
})
