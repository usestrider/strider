/** How far a navigation got, as the model keeps it, and the hint a navigation's timeout gives for each stage. */
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Deadline,
  type MonotonicInstant,
  NetworkRequest,
  NetworkResponse,
  type PageNavigation,
  Route,
  Target,
  type Url,
  type UserContext
} from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Scheduler from "effect/Scheduler"
import { TestClock } from "effect/testing"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Model from "../src/internal/model.ts"
import * as PageImpl from "../src/internal/page.ts"
import * as UrlPattern from "../src/internal/urlPattern.ts"

const page = "page" as Target.NavigableId
const navigation = "navigation" as PageNavigation.Id
const ms = (millis: number) => (millis * 1e6) as MonotonicInstant.MonotonicInstant

let time = ms(0)
const clock: BrowserClock.BrowserClock = { now: () => time, sleep: () => Effect.void }

const request = (
  hop: string,
  url: string,
  of: Option.Option<PageNavigation.Id> = Option.some(navigation),
  navigable = page
) =>
  new NetworkRequest.NetworkRequest({
    hop: hop as NetworkRequest.HopId,
    method: "GET",
    url: url as Url.Url,
    headerFields: [],
    headers: Headers.empty,
    resourceType: "document",
    cause: Option.none(),
    initiator: { _tag: "Document", navigable, navigation: of },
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
  it.effect("ends back when the iframe is removed after the command reply with no navigation outcome", () =>
    Effect.scoped(Effect.gen(function*() {
      const waiting = yield* Deferred.make<void>()
      const { attach, sink } = yield* Model.make()
      const fake = yield* Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink)
      const frame = "child" as Target.NavigableId
      const model = yield* attach({
        ...fake,
        traverse: () =>
          sink({
            _tag: "NavigationStarted",
            navigable: frame,
            navigation,
            url: "https://example.test/first" as Url.Url,
            initiatedAs: "traversal",
            sameDocument: false
          }).pipe(Effect.as(Option.some(navigation)))
      })
      const browser = yield* BrowserImpl.make({
        ...model,
        navigation: (id) => model.navigation(id).pipe(Effect.tap(() => Deferred.succeed(waiting, undefined)))
      })
      const tab = yield* browser.newPage()
      yield* sink({ _tag: "FrameAdded", frame, page: tab.id, parent: tab.id })
      const back = yield* tab.back().pipe(Deadline.within("1 second"), Effect.flip, Effect.forkChild)
      yield* Deferred.await(waiting)
      yield* sink({
        _tag: "NavigableRemoved",
        navigable: frame,
        reason: new Target.FrameDetached({}),
        evidence: "cdp:Page.frameDetached"
      })
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(back)
      assert.strictEqual(error._tag, "TargetGone", String(error))
      if (error._tag === "TargetGone") assert.deepStrictEqual(error.target, { _tag: "Frame", id: frame })
    })).pipe(Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))))

  it.effect("says a traversal didn't show what it did when the deadline ends the command", () =>
    Effect.scoped(Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const { attach, sink } = yield* Model.make()
      const fake = yield* Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink)
      const model = yield* attach({
        ...fake,
        traverse: () => Effect.andThen(Deferred.succeed(sent, undefined), Effect.never)
      })
      const browser = yield* BrowserImpl.make(model)
      const tab = yield* browser.newPage()
      const back = yield* tab.back().pipe(Deadline.within("1 second"), Effect.flip, Effect.forkChild)
      yield* Deferred.await(sent)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(back)
      assert(Deadline.isTimeout(error), String(error))
      assert.deepStrictEqual(
        error.hint,
        Option.some("The browser didn't show what the traversal did before the deadline; it may have started")
      )
    })).pipe(Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))))

  const frame = "child" as Target.NavigableId
  const url = "https://example.test/first" as Url.Url
  const started = (
    id: PageNavigation.Id,
    navigable: Target.NavigableId
  ): Extract<Adapter.Fact, { _tag: "NavigationStarted" }> => ({
    _tag: "NavigationStarted",
    navigable,
    navigation: id,
    url,
    initiatedAs: "traversal",
    sameDocument: false
  })
  const removed = (navigable: Target.NavigableId, reason: Target.CloseReason): Adapter.Fact => ({
    _tag: "NavigableRemoved",
    navigable,
    reason,
    evidence: "cdp:Page.frameDetached"
  })
  const failed: Adapter.Fact = {
    _tag: "NavigationEnded",
    navigation,
    outcome: { _tag: "Failed", error: "net::ERR_ABORTED", errorDocument: Option.none() },
    evidence: "cdp:Network.loadingFailed"
  }

  it.effect("keeps where a traversal was going after its iframe moves on twice and its document is gone", () =>
    Effect.scoped(Effect.gen(function*() {
      const { attach, sink } = yield* Model.make()
      const fake = yield* Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink)
      const later = (name: string): Adapter.Fact => ({
        _tag: "NavigationStarted",
        navigable: frame,
        navigation: name as PageNavigation.Id,
        url: `https://example.test/${name}` as Url.Url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      const model = yield* attach({
        ...fake,
        traverse: () =>
          Effect.forEach(
            [
              started(navigation, frame),
              {
                _tag: "NavigationEnded",
                navigation,
                outcome: { _tag: "Committed", document: "replaced" as Target.DocumentId, response: Option.none() },
                evidence: "bidi:browsingContext.navigationCommitted"
              } satisfies Adapter.Fact,
              later("second"),
              later("third")
            ],
            sink,
            { discard: true }
          ).pipe(Effect.as(Option.some(navigation)))
      })
      const browser = yield* BrowserImpl.make(model)
      const tab = yield* browser.newPage()
      yield* sink({ _tag: "FrameAdded", frame, page: tab.id, parent: tab.id })
      const back = Option.getOrThrow(yield* tab.back())
      assert.strictEqual(back.url, url)
    })).pipe(Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))))

  // Firefox starts a traversal held by beforeunload without a URL, and a redirected one at the original URL.
  // The returning iframe calls location.replace before the adapter can answer the page's command.
  for (
    const [reason, initial] of [
      ["accepting beforeunload", "about:blank"],
      ["a redirect", "https://example.test/redirect"]
    ] as const
  ) {
    it.effect(`back reports the replaced iframe document's committed URL after ${reason}`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { attach, sink } = yield* Model.make()
        const fake = yield* Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink)
        const document = "returning" as Target.DocumentId
        const next = "next" as PageNavigation.Id
        const later = "https://example.test/later" as Url.Url
        const commit = {
          _tag: "DocumentCommitted",
          document,
          navigable: frame,
          url,
          origin: "https://example.test",
          name: Option.none(),
          createdBy: { _tag: "Navigation", navigation },
          replaced: Option.none(),
          evidence: "bidi:browsingContext.navigationCommitted"
        } satisfies Adapter.Fact
        const facts: Array<Adapter.Fact> = [
          { ...started(navigation, frame), url: initial as Url.Url, initiatedAs: "crossDocument" },
          commit,
          {
            _tag: "NavigationEnded",
            navigation,
            outcome: { _tag: "Committed", document, response: Option.none() },
            evidence: commit.evidence
          },
          { ...started(next, frame), url: later, initiatedAs: "crossDocument" },
          {
            ...commit,
            document: "replacement" as Target.DocumentId,
            url: later,
            createdBy: { _tag: "Navigation", navigation: next },
            replaced: Option.some(document)
          }
        ]
        const model = yield* attach({
          ...fake,
          traverse: () => Effect.forEach(facts, sink, { discard: true }).pipe(Effect.as(Option.some(navigation)))
        })
        const browser = yield* BrowserImpl.make(model)
        const tab = yield* browser.newPage()
        yield* sink({ _tag: "FrameAdded", frame, page: tab.id, parent: tab.id })
        const back = Option.getOrThrow(yield* tab.back())
        assert.strictEqual(back.url, url)
      })).pipe(Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))))
  }

  it.effect("goto reports the replaced document's committed URL after a redirect", () =>
    Effect.scoped(Effect.gen(function*() {
      const { attach, sink } = yield* Model.make()
      const fake = yield* Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink)
      const document = "redirected" as Target.DocumentId
      const next = "next" as PageNavigation.Id
      const asked = "https://example.test/redirect" as Url.Url
      const later = "https://example.test/later" as Url.Url
      const model = yield* attach({
        ...fake,
        navigate: (navigable) => {
          const commit = {
            _tag: "DocumentCommitted",
            document,
            navigable,
            url,
            origin: "https://example.test",
            name: Option.none(),
            createdBy: { _tag: "Navigation", navigation },
            replaced: Option.none(),
            evidence: "bidi:browsingContext.navigationCommitted"
          } satisfies Adapter.Fact
          const facts: Array<Adapter.Fact> = [
            { ...started(navigation, navigable), url: asked, initiatedAs: "crossDocument" },
            commit,
            {
              _tag: "NavigationEnded",
              navigation,
              outcome: { _tag: "Committed", document, response: Option.none() },
              evidence: commit.evidence
            },
            { ...started(next, navigable), url: later, initiatedAs: "crossDocument" },
            {
              ...commit,
              document: "replacement" as Target.DocumentId,
              url: later,
              createdBy: { _tag: "Navigation", navigation: next },
              replaced: Option.some(document)
            }
          ]
          return Effect.forEach(facts, sink, { discard: true }).pipe(Effect.as(navigation))
        }
      })
      const browser = yield* BrowserImpl.make(model)
      const tab = yield* browser.newPage()
      const gone = yield* tab.goto(asked, { waitUntil: "commit" })
      assert.strictEqual(gone.url, url)
    })).pipe(Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))))

  /**
   * A page with an iframe, whose `back()` the adapter answers after `replied`'s facts, and then the rest of the
   * browser's facts once the caller waits.
   */
  const backInFrame = Effect.fnUntraced(
    function*(replied: ReadonlyArray<Adapter.Fact>, waited: (tab: Target.NavigableId) => ReadonlyArray<Adapter.Fact>) {
      const waiting = yield* Deferred.make<void>()
      const { attach, sink } = yield* Model.make()
      const fake = yield* Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink)
      let tabId: Target.NavigableId
      const model = yield* attach({
        ...fake,
        traverse: () =>
          Effect.suspend(() =>
            Effect.forEach([started(navigation, frame), ...replied], (fact) =>
              sink(
                fact._tag === "NavigableRemoved" && fact.navigable === page ? { ...fact, navigable: tabId } : fact
              ), { discard: true })
          ).pipe(Effect.as(Option.some(navigation)))
      })
      let entry: Model.NavigationEntry | undefined
      const browser = yield* BrowserImpl.make({
        ...model,
        navigation: (id) =>
          model.navigation(id).pipe(Effect.tap((found) => {
            entry = found
            return Deferred.succeed(waiting, undefined)
          }))
      })
      const tab = yield* browser.newPage()
      tabId = tab.id
      yield* sink({ _tag: "FrameAdded", frame, page: tab.id, parent: tab.id })
      const back = yield* tab.back().pipe(Deadline.within("1 second"), Effect.flip, Effect.forkChild)
      yield* Deferred.await(waiting)
      for (const fact of waited(tab.id)) yield* sink(fact)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(back)
      return { entry: entry!, error, model, tab: tab.id }
    },
    Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))
  )

  const gone = (error: unknown, target: unknown, reason?: string) => {
    const found = error as Target.TargetGone
    assert.strictEqual(found._tag, "TargetGone", String(error))
    assert.deepStrictEqual(found.target, target)
    if (reason !== undefined) assert.strictEqual(found.reason._tag, reason)
  }
  const others = Array.from({ length: 300 }, (_, index) => started(`other-${index}` as PageNavigation.Id, frame))

  it.effect("ends back when the iframe is removed before the caller waits", () =>
    Effect.scoped(Effect.gen(function*() {
      const { error } = yield* backInFrame([removed(frame, new Target.FrameDetached({}))], () => [])
      gone(error, { _tag: "Frame", id: frame })
    })))

  it.effect("ends back when the removed iframe's start is no longer among the latest", () =>
    Effect.scoped(Effect.gen(function*() {
      const { error } = yield* backInFrame([], () => [...others, removed(frame, new Target.FrameDetached({}))])
      gone(error, { _tag: "Frame", id: frame })
    })))

  for (const first of ["with no outcome", "after a failure"] as const) {
    it.effect(`blames the page, not its iframe, when a crash removes both (${first})`, () =>
      Effect.scoped(Effect.gen(function*() {
        const reason = new Target.PageCrashed({})
        const { error, tab } = yield* backInFrame([], (tab) => [
          ...(first === "after a failure" ? [failed] : []),
          removed(frame, reason),
          removed(tab, reason)
        ])
        gone(error, { _tag: "Page", id: tab }, "PageCrashed")
      })))
  }

  it.effect("gives a waiting caller an outcome that arrives after its frame's removal", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      yield* fold.sink({ _tag: "FrameAdded", frame, page, parent: page })
      yield* fold.sink(started(navigation, frame))
      const entry = yield* fold.navigation(navigation)
      yield* fold.sink(removed(frame, new Target.FrameDetached({})))
      yield* fold.sink(failed)
      assert.strictEqual((yield* Deferred.await(entry.outcome))._tag, "Failed")
    }))

  it.effect("keeps nothing of a removed iframe's traversal once the call ends", () =>
    Effect.scoped(Effect.gen(function*() {
      const { entry, model } = yield* backInFrame([], () => [removed(frame, new Target.FrameDetached({}))])
      assert.notStrictEqual(yield* model.navigation(navigation), entry)
      assert.deepStrictEqual(model.progress(navigation), Option.none())
    })))

  it.effect("releases a goto interrupted while the fold is registering its outcome wait", () =>
    Effect.scoped(Effect.gen(function*() {
      const acquiring = yield* Deferred.make<void>()
      // Let a fact yield inside the fold so the goto can queue behind it.
      const { attach, sink } = yield* Model.make().pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 10))
      const fake = yield* Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink)
      const model = yield* attach({ ...fake, navigate: () => Effect.succeed(navigation) })
      const url = "https://example.test/awaited"
      let tabId: Target.NavigableId
      const browser = yield* BrowserImpl.make({
        ...model,
        navigation: Effect.fnUntraced(function*(id: PageNavigation.Id) {
          yield* sink({ _tag: "RequestSent", request: request("awaited.0", url, Option.some(id), tabId) }).pipe(
            Effect.forkIn(model.scope, { startImmediately: true })
          )
          yield* Deferred.succeed(acquiring, undefined)
          return yield* model.navigation(id)
        })
      })
      const tab = yield* browser.newPage()
      tabId = tab.id
      const waiting = yield* tab.goto(url).pipe(Effect.forkChild)
      yield* Deferred.await(acquiring)
      yield* Fiber.interrupt(waiting)
      for (let index = 0; index < 260; index++) {
        const id = `later-${index}`
        yield* sink({ _tag: "RequestSent", request: request(id, url, Option.some(id as PageNavigation.Id), tab.id) })
      }
      assert.deepStrictEqual(model.progress(navigation), Option.none())
    })))

  it.effect("releases a navigation command interrupted as it starts", () =>
    Effect.scoped(Effect.gen(function*() {
      const registered = yield* Deferred.make<void>()
      const { attach, sink } = yield* Model.make()
      const fake = yield* Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink)
      const model = yield* attach({ ...fake, navigate: () => Effect.never })
      const browser = yield* BrowserImpl.make({
        ...model,
        navigationCommand: (frame) => {
          const command = model.navigationCommand(frame)
          Deferred.doneUnsafe(registered, Effect.void)
          return command
        }
      })
      const tab = yield* browser.newPage()
      const waiting = yield* tab.goto("https://example.test/navigation").pipe(
        Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
        Effect.forkChild
      )
      yield* Deferred.await(registered)
      yield* Fiber.interrupt(waiting)
      // No command remains. Later page-initiated navigations must age out normally.
      const url = "https://example.test/later"
      for (let index = 0; index < 260; index++) {
        const id = `later-${index}`
        yield* sink({ _tag: "RequestSent", request: request(id, url, Option.some(id as PageNavigation.Id), tab.id) })
      }
      assert.deepStrictEqual(model.progress("later-0" as PageNavigation.Id), Option.none())
    })))

  for (const kind of ["fragment", "error page"] as const) {
    it.effect(`describes the document for a navigation (${kind}) that ended before the reply`, () =>
      Effect.gen(function*() {
        const fold = yield* setup
        const document = "document" as Target.DocumentId
        const url = "https://example.test/#section" as Url.Url
        const command = fold.navigationCommand(page)
        yield* fold.sink({
          _tag: "NavigationStarted",
          navigation,
          navigable: page,
          url,
          initiatedAs: kind === "fragment" ? "fragment" : "crossDocument",
          sameDocument: kind === "fragment"
        })
        if (kind === "error page") {
          yield* fold.sink({
            _tag: "DocumentCommitted",
            document,
            navigable: page,
            url,
            origin: "null",
            name: Option.none(),
            createdBy: { _tag: "ErrorPage", navigation },
            replaced: Option.none(),
            evidence: "bidi:browsingContext.navigationCommitted"
          })
        }
        yield* fold.sink({
          _tag: "NavigationEnded",
          navigation,
          outcome: kind === "fragment"
            ? { _tag: "SameDocument", document, via: "fragment" }
            : { _tag: "Failed", error: "network error", errorDocument: Option.some(document) },
          evidence: kind === "fragment"
            ? "cdp:Page.navigatedWithinDocument"
            : "bidi:browsingContext.navigationCommitted"
        })
        const hint = PageImpl.navigationHint(fold.progress(navigation), ms(10), "strict")
        command.end()
        assert.notInclude(hint, kind === "fragment" ? "committed a document" : "without a document")
      }))
  }

  it.effect("includes the error document Firefox later attributed to a failed navigation", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const url = "https://example.test/" as Url.Url
      const document = "error-page" as Target.DocumentId
      yield* fold.sink({
        _tag: "NavigationStarted",
        navigable: page,
        navigation,
        url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      yield* fold.sink({
        _tag: "NavigationEnded",
        navigation,
        outcome: { _tag: "Failed", error: "network error", errorDocument: Option.none() },
        evidence: "bidi:browsingContext.navigate"
      })
      yield* fold.sink({
        _tag: "DocumentCommitted",
        document,
        navigable: page,
        url: "about:neterror" as Url.Url,
        origin: "null",
        name: Option.none(),
        createdBy: { _tag: "UnattributedErrorPage" },
        replaced: Option.none(),
        evidence: "bidi:browsingContext.navigationCommitted"
      })
      yield* fold.sink({ _tag: "ErrorDocumentAttributed", document, navigation })
      assert.include(PageImpl.navigationHint(fold.progress(navigation), ms(10), "strict"), "committed an error page")
    }))

  it.effect("clears an awaited navigation's ended pause after other pauses fill the obligation index", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const url = "https://example.test/document"
      const pause = (id: string, nav: PageNavigation.Id, frame: Target.NavigableId) =>
        fold.sink({
          _tag: "ObligationOpened",
          obligation: id as Adapter.ObligationId,
          subject: {
            _tag: "PausedRequest",
            phase: "request",
            request: request(id, url, Option.some(nav), frame),
            response: Option.none(),
            challenge: Option.none()
          }
        })
      yield* fold.navigation(navigation)
      yield* pause("waiting", navigation, page)
      for (let index = 0; index < Fold.maxHops; index++) {
        const frame = `child-${index}` as Target.NavigableId
        yield* fold.sink({ _tag: "FrameAdded", frame, page, parent: page })
        yield* pause(frame, `nav-${index}` as PageNavigation.Id, frame)
      }
      yield* fold.sink({
        _tag: "ObligationEnded",
        obligation: "waiting" as Adapter.ObligationId,
        reason: "targetGone",
        evidence: "request canceled"
      })
      const hint = PageImpl.navigationHint(fold.progress(navigation), ms(10), "strict")
      yield* fold.forget(navigation)
      assert.notInclude(hint, "paused")
    }))

  it.effect("does not report an unanswered request after seeing a response-phase pause and its decision", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const url = "https://example.test/response"
      const sent = request("document.0", url)
      const obligation = "response pause" as Adapter.ObligationId
      yield* fold.sink({ _tag: "RequestSent", request: sent })
      yield* fold.sink({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "PausedRequest",
          phase: "response",
          request: sent,
          response: Option.some(response("document.0", url, 200)),
          challenge: Option.none()
        }
      })
      fold.requestDecided(obligation)
      assert.notInclude(PageImpl.navigationHint(fold.progress(navigation), ms(10), "strict"), "no response came")
    }))

  it.effect("keeps the response of an awaited navigation after other document requests fill the hop index", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const url = "https://example.test/waiting"
      yield* fold.navigation(navigation)
      yield* fold.sink({ _tag: "RequestSent", request: request("waiting.0", url) })
      for (let i = 0; i < Fold.maxHops; i++) {
        const hop = `background-${i}`
        const frame = `frame-${i}` as Target.NavigableId
        yield* fold.sink({ _tag: "FrameAdded", frame, page, parent: page })
        yield* fold.sink({
          _tag: "RequestSent",
          request: request(hop, url, Option.some(hop as PageNavigation.Id), frame)
        })
      }
      yield* fold.sink({ _tag: "ResponseReceived", response: response("waiting.0", url, 200) })
      assert.notInclude(PageImpl.navigationHint(fold.progress(navigation), ms(10), "strict"), "no response came")
    }))

  it.effect("ends a route pause when the browser ends the obligation and its request", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const sent = request("auth.0", "https://example.test/login")
      const obligation = "auth" as Adapter.ObligationId
      yield* fold.sink({ _tag: "RequestSent", request: sent })
      yield* fold.sink({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "PausedRequest",
          phase: "auth",
          response: Option.none(),
          challenge: Option.none(),
          request: sent
        }
      })
      fold.routeAsked(obligation, Option.some(UrlPattern.snapshot("**/login")))
      yield* fold.sink({ _tag: "ObligationEnded", obligation, reason: "targetGone", evidence: "request canceled" })
      yield* fold.sink({
        _tag: "RequestFailed",
        hop: sent.hop,
        error: "canceled",
        canceled: true,
        requestHeadersBytes: Option.none(),
        responseHeadersBytes: Option.none(),
        at: ms(1)
      })
      assert.deepStrictEqual(progress(fold).paused, Option.none())
    }))

  it.effect("keeps a redirected hop paused when the previous hop's decision finishes", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const pause = (hop: string, url: string, obligation: Adapter.ObligationId) =>
        fold.sink({
          _tag: "ObligationOpened",
          obligation,
          subject: {
            _tag: "PausedRequest",
            phase: "request",
            response: Option.none(),
            challenge: Option.none(),
            request: request(hop, url)
          }
        })
      const first = "first pause" as Adapter.ObligationId
      const second = "redirect pause" as Adapter.ObligationId
      yield* pause("a.0", "https://example.test/start", first)
      yield* pause("a.1", "https://example.test/end", second)
      const route = Option.some(UrlPattern.snapshot("**/end"))
      fold.routeAsked(second, route)
      fold.requestDecided(first)
      assert.deepStrictEqual(progress(fold).paused, Option.some({ route }))
    }))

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
  it.effect("returns frame report history to its bound when concurrent commands finish", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const frames: Array<Target.NavigableId> = []
      const commands: Array<Model.NavigationCommand> = []
      for (let index = 0; index < 1025; index++) {
        const frame = `child-${index}` as Target.NavigableId
        yield* fold.sink({ _tag: "FrameAdded", frame, page, parent: page })
        frames.push(frame)
        commands.push(fold.navigationCommand(frame))
        yield* fold.sink({
          _tag: "NavigationStarted",
          navigation: `nav-${index}` as PageNavigation.Id,
          navigable: frame,
          url: "about:blank" as Url.Url,
          initiatedAs: "crossDocument",
          sameDocument: false
        })
      }
      for (const command of commands) command.end()
      assert.isAtMost(frames.filter((frame) => fold.reportedNavigations(frame).length > 0).length, 1024)
    }))

  it.effect("does not attribute a second command's request to the first when every report slot has a live command", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const occupied: Array<Model.NavigationCommand> = []
      for (let index = 0; index < 1024; index++) {
        const frame = `child-${index}` as Target.NavigableId
        yield* fold.sink({ _tag: "FrameAdded", frame, page, parent: page })
        occupied.push(fold.navigationCommand(frame))
      }
      const url = "https://example.test/waiting"
      const before = fold.reportedSequence()
      const first = fold.navigationCommand(page)
      occupied.pop()!.end()
      const second = fold.navigationCommand(page)
      yield* fold.sink({ _tag: "RequestSent", request: request("second.0", url) })
      const reports = fold.reportedNavigations(page).filter((each) => each.sequence > before)
      const attributed = first.overlapped() ? Option.none() : PageImpl.commandsNavigation(reports, Option.some(url))
      first.end()
      second.end()
      for (const command of occupied) command.end()
      assert.deepStrictEqual(attributed, Option.none())
    }))

  it.effect("remembers overlapping commands when other frames fill the report index", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const first = fold.navigationCommand(page)
      const url = "about:blank" as Url.Url
      for (let i = 0; i < 1024; i++) {
        const frame = `child-${i}` as Target.NavigableId
        yield* fold.sink({ _tag: "FrameAdded", page, parent: page, frame })
        yield* fold.sink({
          _tag: "NavigationStarted",
          navigation: `nav-${i}` as PageNavigation.Id,
          navigable: frame,
          url,
          initiatedAs: "crossDocument",
          sameDocument: false
        })
      }
      const second = fold.navigationCommand(page)
      assert.deepStrictEqual([first.overlapped(), second.overlapped()], [true, true])
    }))

  it.effect("does not register a removed page again when a late navigation request arrives", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      yield* fold.sink({ _tag: "RequestSent", request: request("a.0", "https://example.test/start") })
      yield* fold.sink({
        _tag: "NavigableRemoved",
        navigable: page,
        reason: new Target.PageClosed({ by: "command" }),
        evidence: "test"
      })
      yield* fold.sink({ _tag: "RequestSent", request: request("a.1", "https://example.test/end") })
      assert.deepStrictEqual(fold.reportedNavigations(page), [])
      assert.deepStrictEqual(fold.progress(navigation), Option.none())
    }))

  it.effect("does not count an evicted navigation's redirect as a new command's first report", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      yield* fold.sink({ _tag: "RequestSent", request: request("old.0", "https://example.test/start") })
      for (let i = 0; i < 8; i++) {
        yield* fold.sink({
          _tag: "NavigationStarted",
          navigation: `fragment-${i}` as PageNavigation.Id,
          navigable: page,
          url: `https://example.test/current#${i}` as Url.Url,
          initiatedAs: "fragment",
          sameDocument: true
        })
      }
      const before = fold.reportedSequence()
      const url = "https://example.test/redirected" as Url.Url
      yield* fold.sink({ _tag: "RequestSent", request: request("old.1", url) })
      const since = fold.reportedNavigations(page).filter((each) => each.sequence > before)
      assert.deepStrictEqual(PageImpl.commandsNavigation(since, Option.some(url)), Option.none())
    }))

  it.effect("keeps two command URL matches ambiguous when only the later one fits in history", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      const url = "https://example.test/a" as Url.Url
      const before = fold.reportedSequence()
      for (let i = 0; i < 9; i++) {
        yield* fold.sink({
          _tag: "NavigationStarted",
          navigation: `nav-${i}` as PageNavigation.Id,
          navigable: page,
          url: i === 0 || i === 8 ? url : `https://example.test/other#${i}` as Url.Url,
          initiatedAs: "crossDocument",
          sameDocument: false
        })
      }
      const since = fold.reportedNavigations(page).filter((each) => each.sequence > before)
      assert.deepStrictEqual(PageImpl.commandsNavigation(since, Option.some(url)), Option.none())
    }))

  it.effect("keeps a newer start when a previous navigation reports another request hop", () =>
    Effect.gen(function*() {
      const fold = yield* setup
      yield* fold.sink({ _tag: "RequestSent", request: request("old.0", "https://example.test/old") })
      const next = "next" as PageNavigation.Id
      yield* fold.sink({
        _tag: "NavigationStarted",
        navigation: next,
        navigable: page,
        url: "https://example.test/new" as Url.Url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      yield* fold.sink({ _tag: "RequestSent", request: request("old.1", "https://example.test/redirected") })
      assert.deepStrictEqual(fold.latestNavigation(page), Option.some(next))
    }))

  for (const removed of ["page", "child frame"] as const) {
    it.effect(`drops navigation progress with its ${removed}`, () =>
      Effect.gen(function*() {
        const fold = yield* setup
        const navigable = removed === "page" ? page : "child" as Target.NavigableId
        if (removed === "child frame") yield* fold.sink({ _tag: "FrameAdded", page, parent: page, frame: navigable })
        yield* fold.sink({
          _tag: "NavigationStarted",
          navigation,
          navigable,
          url: "https://example.test/" as Url.Url,
          initiatedAs: "crossDocument",
          sameDocument: false
        })
        yield* fold.sink({
          _tag: "NavigableRemoved",
          navigable,
          reason: new Target.PageClosed({ by: "command" }),
          evidence: "test"
        })
        assert.deepStrictEqual(fold.progress(navigation), Option.none())
      }))
  }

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
  it.effect("returns a committed goto when other navigations fill the outcome history before its command replies", () => {
    const replied = Deferred.makeUnsafe<void>()
    const url = "https://example.test/committed"
    let other: Target.NavigableId
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter) => ({
        ...adapter,
        navigate: Effect.fnUntraced(function*(...args: Parameters<typeof adapter.navigate>) {
          const [target, destination, options] = args
          const id = yield* adapter.navigate(target, destination, options)
          for (let index = 0; index < 260; index++) yield* adapter.navigate(other, destination, options)
          yield* Deferred.succeed(replied, undefined)
          return id
        })
      })))
    )
    return Effect.scoped(Effect.gen(function*() {
      const tab = yield* Browser.newPage()
      other = (yield* Browser.newPage()).id
      const pending = yield* tab.goto(url).pipe(Deadline.within("1 second"), Effect.result, Effect.forkChild)
      yield* Deferred.await(replied)
      yield* TestClock.adjust("1 second")
      const result = yield* Fiber.join(pending)
      if (result._tag === "Failure") assert.fail(String(result.failure))
    })).pipe(
      Effect.provide(layer),
      Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))
    )
  })

  it.effect("delivers a shared navigation's outcome after one of its two goto callers is interrupted", () =>
    Effect.scoped(Effect.gen(function*() {
      const bothWaiting = yield* Deferred.make<void>()
      const { attach, sink } = yield* Model.make()
      const fake = yield* Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink)
      // Two command replies that name the same reserved loader share its navigation id.
      const model = yield* attach({ ...fake, navigate: () => Effect.succeed(navigation) })
      let readers = 0
      const browser = yield* BrowserImpl.make({
        ...model,
        navigation: (id) =>
          model.navigation(id).pipe(
            Effect.tap(() => ++readers === 2 ? Deferred.succeed(bothWaiting, undefined) : Effect.void)
          )
      })
      const tab = yield* browser.newPage()
      const other = yield* browser.newPage()
      const url = "https://example.test/shared" as Url.Url
      const goto = tab.goto(url).pipe(Deadline.within("1 second"), Effect.flip)
      const first = yield* goto.pipe(Effect.forkChild)
      const second = yield* goto.pipe(Effect.forkChild)
      yield* Deferred.await(bothWaiting)
      yield* sink({
        _tag: "NavigationStarted",
        navigable: tab.id,
        navigation,
        url,
        initiatedAs: "crossDocument",
        sameDocument: false
      })
      yield* Fiber.interrupt(first)
      for (let index = 0; index < 260; index++) {
        yield* fake.navigate(other.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      }
      yield* sink({
        _tag: "NavigationEnded",
        navigation,
        outcome: { _tag: "NoContent", status: 204, response: Option.none() },
        evidence: "cdp:Network.responseReceived"
      })
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(second)
      assert.strictEqual(error._tag, "PageError", String(error))
    })).pipe(Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))))

  it.effect("does not deny a document commit received before a navigation command replies", () => {
    const committed = Deferred.makeUnsafe<void>()
    const url = "https://example.test/committed" as Url.Url
    const layer = BrowserImpl.layer((sink) => {
      const report = Effect.fnUntraced(function*(fact: Adapter.Fact) {
        yield* sink(fact)
        if (fact._tag !== "NavigationStarted") return
        yield* sink({
          _tag: "RequestSent",
          request: request("document.0", url, Option.some(fact.navigation), fact.navigable)
        })
        yield* sink({ _tag: "ResponseReceived", response: response("document.0", url, 200) })
      })
      return Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(report).pipe(Effect.map((adapter) => ({
        ...adapter,
        navigate: (...args: Parameters<typeof adapter.navigate>) =>
          adapter.navigate(...args).pipe(
            Effect.andThen(Deferred.succeed(committed, undefined)),
            Effect.andThen(Effect.never)
          )
      })))
    })
    return Effect.scoped(Effect.gen(function*() {
      const tab = yield* Browser.newPage()
      const pending = yield* tab.goto(url).pipe(Deadline.within("1 second"), Effect.flip, Effect.forkChild)
      yield* Deferred.await(committed)
      assert.strictEqual(yield* tab.url, url)
      yield* TestClock.adjust("1 second")
      const error = yield* Fiber.join(pending)
      assert(Deadline.isTimeout(error), String(error))
      assert.notInclude(Option.getOrThrow(error.hint), "no document committed")
    })).pipe(
      Effect.provide(layer),
      Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))
    )
  })

  for (const refused of [false, true]) {
    it.effect(`remembers the route decision while the browser applies ${refused ? "the fallback" : "its decision"}`, () => {
      const deciding = Deferred.makeUnsafe<void>()
      const url = "https://example.test/held"
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({
            entries: Fake.capabilities.map((entry) =>
              entry.name === "interception.request" ? { ...entry, status: "supported", limitations: [] } : entry
            )
          })
        })(sink).pipe(Effect.map((adapter) => ({
          ...adapter,
          navigate: (navigable: Target.NavigableId) =>
            Effect.as(
              sink({
                _tag: "ObligationOpened",
                obligation: "held" as Adapter.ObligationId,
                subject: {
                  _tag: "PausedRequest",
                  phase: "request",
                  response: Option.none(),
                  challenge: Option.none(),
                  request: request("held.0", url, Option.some(navigation), navigable)
                }
              }),
              navigation
            ),
          resolve: (_obligation, decision) =>
            refused && decision._tag === "Fail"
              ? Effect.fail(
                new Adapter.AdapterError({
                  reason: { _tag: "Unsupported", capability: "interception.request", hint: "decision refused" }
                })
              )
              : Effect.andThen(Deferred.succeed(deciding, undefined), Effect.never)
        })))
      )
      return Effect.scoped(Effect.gen(function*() {
        const tab = yield* Browser.newPage()
        let asked = false
        yield* tab.route(url, () => {
          asked = true
          return refused ? Route.abort() : Route.continue
        })
        const pending = yield* tab.goto(url).pipe(Deadline.within("1 second"), Effect.flip, Effect.forkChild)
        yield* Deferred.await(deciding)
        assert.isTrue(asked)
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(pending)
        assert(Deadline.isTimeout(error), String(error))
        const hint = Option.getOrThrow(error.hint)
        assert.notInclude(hint, "no route was asked")
        if (refused) assert.notInclude(hint, "no route decided it")
      })).pipe(
        Effect.provide(layer),
        Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))
      )
    })
  }

  for (const reply of ["acknowledged", "unanswered"] as const) {
    it.effect(`keeps the progress of an ${reply} goto while another tab navigates`, () => {
      const background = Deferred.makeUnsafe<
        (tab: Target.NavigableId) => Effect.Effect<unknown, Adapter.AdapterError>
      >()
      const url = "https://example.test/waiting" as Url.Url
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: [...Fake.capabilities] })
        })(sink).pipe(Effect.map((fake) => ({
          ...fake,
          navigate: Effect.fnUntraced(
            function*(navigable: Target.NavigableId, target: string, options: Adapter.NavigateOptions) {
              yield* sink({
                _tag: "NavigationStarted",
                navigation,
                navigable,
                url,
                initiatedAs: "crossDocument",
                sameDocument: false
              })
              yield* Deferred.succeed(background, (tab) => fake.navigate(tab, target, options))
              if (reply === "unanswered") return yield* Effect.never
              return navigation
            }
          )
        })))
      )
      return Effect.scoped(Effect.gen(function*() {
        const tab = yield* Browser.newPage()
        const other = yield* Browser.newPage()
        const pending = yield* tab.goto(url).pipe(Deadline.within("1 second"), Effect.flip, Effect.forkChild)
        const navigateOtherTab = yield* Deferred.await(background)
        yield* TestClock.adjust("1 millis")
        // These are page-initiated navigations; no caller waits for their outcome or calls model.forget.
        for (let index = 0; index < 260; index++) yield* navigateOtherTab(other.id)
        yield* TestClock.adjust("1 second")
        const error = yield* Fiber.join(pending)
        assert(Deadline.isTimeout(error), String(error))
        if (reply === "acknowledged") assert.strictEqual(error.phase, "postcondition")
        if (reply === "unanswered") {
          assert.notInclude(Option.getOrThrow(error.hint), "reported nothing")
          return
        }
        assert.deepStrictEqual(
          error.hint,
          Option.some(`The navigation to "${url}" started, but sent no request before the deadline`)
        )
      })).pipe(
        Effect.provide(layer),
        Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))
      )
    })
  }

  for (const scenario of ["different URL", "same URL except fragment", "reload"] as const) {
    it.effect(`does not attribute a concurrent goto in the same frame to an unanswered command (${scenario})`, () => {
      const firstSent = Deferred.makeUnsafe<void>()
      const secondStarted = Deferred.makeUnsafe<void>()
      const first = "https://example.test/first"
      const second = scenario === "same URL except fragment" ? `${first}#other` : "https://example.test/second"
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: [...Fake.capabilities] })
        })(sink).pipe(Effect.map((fake) => ({
          ...fake,
          reload: () => Effect.andThen(Deferred.succeed(firstSent, undefined), Effect.never),
          navigate: (navigable: Target.NavigableId, url: string) =>
            url === first
              ? Effect.andThen(Deferred.succeed(firstSent, undefined), Effect.never)
              : Effect.andThen(
                sink({
                  _tag: "NavigationStarted",
                  navigable,
                  navigation: "second" as PageNavigation.Id,
                  url: url as Url.Url,
                  initiatedAs: "crossDocument",
                  sameDocument: false
                }),
                Effect.andThen(Deferred.succeed(secondStarted, undefined), Effect.never)
              )
        })))
      )
      return Effect.scoped(Effect.gen(function*() {
        const tab = yield* Browser.newPage()
        const pending = yield* (scenario === "reload" ? tab.reload() : tab.goto(first)).pipe(
          Deadline.within("200 millis"),
          Effect.flip,
          Effect.forkChild
        )
        yield* Deferred.await(firstSent)
        yield* tab.goto(second).pipe(Effect.forkChild)
        yield* Deferred.await(secondStarted)
        yield* TestClock.adjust("200 millis")
        const error = yield* Fiber.join(pending)
        assert(Deadline.isTimeout(error), String(error))
        assert.deepStrictEqual(
          error.hint,
          Option.some("The browser didn't answer the navigation before the deadline; it may have started")
        )
      })).pipe(
        Effect.provide(layer),
        Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))
      )
    })
  }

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

  it("says none of its stages was kept, without claiming none happened", () => {
    const nothing = "The navigation had no outcome before the deadline, and none of its stages was kept"
    assert.deepStrictEqual(hint(Option.none()), { local: nothing, strict: nothing })
    assert.deepStrictEqual(hint(at({})), { local: nothing, strict: nothing })
  })

  it("says it committed or ended while its command was unanswered", () => {
    assert.deepStrictEqual(
      hint(at({ ...sent, ended: { document: "new", outcome: "Committed" } })).local,
      `The navigation to "${url}" committed a document, but the browser didn't answer the navigation before the deadline`
    )
    assert.deepStrictEqual(
      hint(at({ ...sent, ended: { document: "none", outcome: "Failed" } })).strict,
      `The navigation to "https://example.com/secret?token=REDACTED" ended (Failed) without a document, but the browser didn't answer the navigation before the deadline`
    )
  })

  it("says what a navigation that ended before its command's reply left in its frame", () => {
    assert.strictEqual(
      hint(at({ ...sent, ended: { document: "same", outcome: "SameDocument" } })).local,
      `The navigation to "${url}" stayed in its document (SameDocument), but the browser didn't answer the navigation before the deadline`
    )
    assert.strictEqual(
      hint(at({ ...sent, ended: { document: "error", outcome: "Failed" } })).local,
      `The navigation to "${url}" failed and committed an error page, but the browser didn't answer the navigation before the deadline`
    )
  })

  it("says a route's decision the browser refused, while the default isn't applied", () => {
    const route = Option.some(UrlPattern.snapshot(/secret/))
    assert.deepStrictEqual(hint(at({ ...sent, paused: Option.some({ route, decided: "default" }) })), {
      local:
        `The navigation's request to "${url}" was decided by the route for /secret/, but the browser refused that decision and hadn't applied the default by the deadline`,
      strict:
        `The navigation's request to "https://example.com/secret?token=REDACTED" was decided by the route for REDACTED, but the browser refused that decision and hadn't applied the default by the deadline`
    })
  })

  it("says a decision the browser hadn't applied, by a route or the default", () => {
    const route = Option.some(UrlPattern.snapshot(/secret/))
    assert.deepStrictEqual(hint(at({ ...sent, paused: Option.some({ route, decided: "route" }) })), {
      local:
        `The navigation's request to "${url}" was decided by the route for /secret/, but the browser hadn't applied the decision by the deadline`,
      strict:
        `The navigation's request to "https://example.com/secret?token=REDACTED" was decided by the route for REDACTED, but the browser hadn't applied the decision by the deadline`
    })
    assert.deepStrictEqual(
      hint(at({ ...sent, paused: Option.some({ route: Option.none(), decided: "default" }) })).local,
      `The navigation's request to "${url}" was paused, and no route decided it; the browser hadn't applied the default by the deadline`
    )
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

describe("the navigation an unanswered command started", () => {
  const reported = (id: string, url: string, sequence: number): Model.ReportedNavigation => ({
    navigation: id as PageNavigation.Id,
    url,
    sequence
  })
  const a = reported("a", "https://example.test/a#top", 1)
  const b = reported("b", "https://example.test/b", 2)

  it("is the only one reported since the command, going where the command went, without the fragment", () => {
    const url = Option.some("https://example.test/a")
    assert.deepStrictEqual(PageImpl.commandsNavigation([a], url), Option.some(a.navigation))
    assert.deepStrictEqual(PageImpl.commandsNavigation([b], url), Option.none())
    // Two reported leave it unknown, even where one went there
    assert.deepStrictEqual(PageImpl.commandsNavigation([a, b], url), Option.none())
    assert.deepStrictEqual(PageImpl.commandsNavigation([], url), Option.none())
  })

  it("is none for a command with nowhere to compare, as a traversal's", () => {
    assert.deepStrictEqual(PageImpl.commandsNavigation([b], Option.none()), Option.none())
  })
})
