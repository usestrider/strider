/**
 * The adapter conformance suite: one set of tests, written against the adapter
 * contract and the facts, run against every backend with a local site. A behavior a backend lacks is asserted
 * as `Unsupported`, never skipped silently.
 *
 * Each block's cases share one browser (`engineConnection.ts`), each with a site and a facts recorder of its own.
 * A case opens its pages in the context the cases share (`shared`), or in contexts of its own (`own`) where it is
 * about cookies, permissions, caches, certificates, downloads or popups, declares on its context, or closes its page
 * or removes its context itself. One that reads launch facts or the default context, kills the browser or declares on
 * the whole browser launches its own (`launched`), and is named in its block's `alone`.
 *
 * Chromium's two iframe cases that `iframeNativeProbe.ts` picks share the browser like the others, and launch their
 * own only with `STRIDER_IFRAME_NATIVE_CAPTURE=1`.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { beforeEach } from "vitest"
import type * as Adapter from "../../../src/internal/adapter.ts"
import * as Matrix from "../../../src/internal/matrix.ts"
import type * as PageNavigation from "../../../src/PageNavigation.ts"
import * as Target from "../../../src/Target.ts"
import type * as UserContext from "../../../src/UserContext.ts"
import * as Connection from "./engineConnection.ts"
import { type Backend, json, makeRecorder, type Recorder, type Site, site, tlsSite } from "./harness.ts"

const timeout = 60_000

/** A connected adapter, its facts and the site, and how the case opens pages and contexts. */
interface World {
  readonly adapter: Adapter.AdapterConnection
  readonly kill: Effect.Effect<void>
  readonly facts: Recorder
  readonly site: Site
  readonly newPage: Effect.Effect<
    { readonly context: UserContext.Id; readonly page: Target.NavigableId },
    Effect.Error<ReturnType<Adapter.AdapterConnection["createUserContext" | "createPage"]>>
  >
  /** A context of the case's own, besides its pages'. */
  readonly newContext: Effect.Effect<
    UserContext.Id,
    Effect.Error<ReturnType<Adapter.AdapterConnection["createUserContext"]>>
  >
}

const contextOptions = { proxy: Option.none(), acceptInsecureCerts: false }

/** A browser of the case's own, launched for it. */
export const launched = Effect.fnUntraced(function*(backend: Backend) {
  const served = yield* site
  const facts = makeRecorder()
  const { adapter, kill } = yield* backend.connect(facts.sink)
  const newContext = adapter.createUserContext(contextOptions)
  const newPage = Effect.gen(function*() {
    const context = yield* newContext
    const page = yield* adapter.createPage(context)
    return { context, page }
  })
  return { adapter, kill, facts, site: served, newPage, newContext } satisfies World
})

class Shared extends Context.Service<Shared, Effect.Success<ReturnType<typeof Connection.make>>>()(
  "conformance/Shared"
) {}

const fromShared = Effect.fnUntraced(function*(backend: Backend, own: boolean) {
  if (backend.ownBrowser?.() === true) return yield* launched(backend)
  const connection = yield* Shared
  // The site first, so it still serves while the case's pages close
  const served = yield* site
  const { newPage, ...opened } = yield* connection.conformance
  return { ...opened, site: served, newPage: newPage(own) } satisfies World
})

/** The shared browser, with the case's pages in the context the cases share. */
const shared = (backend: Backend) => fromShared(backend, false)

/** The shared browser, with each of the case's pages in a context of its own. */
const own = (backend: Backend) => fromShared(backend, true)

/**
 * A block's connection, disposed when its cases are done: connected in a hook, so a case's failure trace holds its
 * own traffic alone, and closed before a case in `alone`, which launches a browser of its own.
 */
const sharedConnection = (backend: Backend, alone: ReadonlyArray<string> = []) => {
  let connection: Effect.Success<ReturnType<typeof Connection.make>>
  const fixture = Layer.effect(
    Shared,
    Effect.gen(function*() {
      connection = yield* Connection.make(backend)
      return connection
    })
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))
  const prepare = () =>
    beforeEach(({ task }) =>
      Effect.runPromise(
        alone.includes(task.name) || backend.ownBrowser?.() === true ? connection.reset : connection.prepare
      )
    )
  return { fixture, prepare }
}

/** Whether the backend has a capability, in full or in part. One it lacks says so in its table. */
const supports = Effect.fnUntraced(function*(world: World, name: string) {
  const entry = (yield* SubscriptionRef.get(world.adapter.capabilities)).entries.find((each) => each.name === name)
  assert.isDefined(entry, `${name} is in the capability table`)
  return entry.status !== "unsupported"
})

// A beforeunload prompt needs the page to have been interacted with: a real click, once the page has
// rendered a frame, since a busy browser drops input that comes before one
const activate = Effect.fnUntraced(function*(world: World, page: Target.NavigableId) {
  yield* evaluate(world, page, "() => new Promise((resolve) => requestAnimationFrame(() => resolve(true)))")
  const none = { alt: false, control: false, meta: false, shift: false }
  yield* world.adapter.dispatchInput(page, [
    { _tag: "Mouse", type: "down", x: 5, y: 5, button: "left", clickCount: 1, modifiers: none, buttons: 1 },
    { _tag: "Mouse", type: "up", x: 5, y: 5, button: "left", clickCount: 1, modifiers: none, buttons: 0 }
  ])
  assert.isTrue(
    yield* evaluate(world, page, "() => navigator.userActivation.hasBeenActive"),
    "the click activated the page"
  )
})

/** The realm of a page's current document in a world, waiting for it if it isn't there yet. */
const mainRealm = Effect.fnUntraced(function*(world: World, navigable: Target.NavigableId) {
  const committed = world.facts.all("DocumentCommitted").findLast((fact) => fact.navigable === navigable)
  assert.isDefined(committed, `no document committed in ${navigable}`)
  // A main-world realm created for the document, or the initial about:blank's, which it reused (probe 2)
  const isMain = (realm: Target.RealmId) =>
    world.facts.all("RealmAdded").some((fact) =>
      fact.realm === realm && fact.kind._tag === "Window" && fact.kind.world._tag === "Main"
    )
  const found = yield* world.facts.next((
    fact
  ): fact is Extract<Adapter.Fact, { _tag: "RealmAdded" | "RealmDocumentAdded" }> =>
    (fact._tag === "RealmAdded" && fact.kind._tag === "Window" && fact.kind.document === committed.document &&
      fact.kind.world._tag === "Main") ||
    (fact._tag === "RealmDocumentAdded" && fact.document === committed.document && isMain(fact.realm))
  )
  return found.realm
})

/** Focuses an input two closed shadow roots deep. */
const focusNestedField = `() => {
  const host = document.body.appendChild(document.createElement("div"))
  const outer = host.attachShadow({ mode: "closed" })
  const inner = outer.appendChild(document.createElement("div")).attachShadow({ mode: "closed" })
  inner.appendChild(document.createElement("input")).focus()
}`

/** Evaluates a function in a page's main world and returns its result as JSON. */
const evaluate = Effect.fnUntraced(function*(
  world: World,
  navigable: Target.NavigableId,
  functionDeclaration: string,
  userActivation = false
) {
  const realm = yield* mainRealm(world, navigable)
  const result = yield* world.adapter.evaluate(realm, {
    functionDeclaration,
    arguments: [],
    awaitPromise: true,
    result: "value",
    userActivation
  })
  assert(result._tag === "Value", `evaluation threw: ${result._tag === "Exception" ? result.text : ""}`)
  return json(result.value)
})

/** Navigates and waits for the navigation's outcome. */
const goto = Effect.fnUntraced(function*(world: World, navigable: Target.NavigableId, url: string) {
  const navigation = yield* world.adapter.navigate(navigable, url, {
    referrer: Option.none(),
    referrerPolicy: Option.none()
  })
  const ended = yield* world.facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
  return { navigation, outcome: ended.outcome }
})

/** Waits for a document's load to complete, so its markup is parsed and its parser scripts have run. */
const loaded = (world: World, document: Target.DocumentId) =>
  world.facts.when("DocumentReadiness", (fact) => fact.document === document && fact.readiness === "complete")

/**
 * Navigates, and waits for the committed document to load: for a case that reads what the document's markup or
 * scripts make, which `goto`'s commit can come before.
 */
const gotoLoaded = Effect.fnUntraced(function*(world: World, navigable: Target.NavigableId, url: string) {
  const { navigation, outcome } = yield* goto(world, navigable, url)
  assert(outcome._tag === "Committed", `outcome ${outcome._tag}`)
  yield* loaded(world, outcome.document)
  return { navigation, document: outcome.document }
})

/**
 * Cancels a download in progress, where the backend can, and checks the refusal where it can't. Shared with the
 * Firefox launched with system access, which can.
 */
export const cancelsDownload = Effect.fnUntraced(function*(world: World) {
  const { context, page } = yield* world.newPage
  const directory = (yield* Effect.promise(() => import("node:os"))).tmpdir() +
    `/strider-canceled-${process.pid}`
  const declared = world.adapter.declare(
    { _tag: "UserContext", context },
    { _tag: "Downloads", behavior: { _tag: "Allow", directory } }
  )
  if (!(yield* supports(world, "downloads"))) {
    const error = yield* Effect.flip(declared)
    assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "downloads" })
    return
  }
  yield* declared
  const { outcome } = yield* goto(world, page, `${world.site.origin}/hello`)
  assert(outcome._tag === "Committed")
  // The download starts only after the previous page has loaded
  yield* world.facts.when(
    "DocumentReadiness",
    (fact) => fact.document === outcome.document && fact.readiness === "complete"
  )
  yield* world.adapter.navigate(page, `${world.site.origin}/slow-download`, {
    referrer: Option.none(),
    referrerPolicy: Option.none()
  })
  const started = yield* world.facts.when("DownloadStarted")
  const canceled = world.adapter.cancelDownload(started.download)
  const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
  if (!capabilities.has("downloads.cancel")) {
    const error = yield* Effect.flip(canceled)
    assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "downloads.cancel" })
    return
  }
  yield* canceled
  const ended = yield* world.facts.when("DownloadEnded", (fact) => fact.download === started.download)
  assert.strictEqual(ended.outcome._tag, "Canceled")
})

/** Registers the conformance suite for a backend. */
export const conformance = (backend: Backend) =>
  describe(`${backend.name} adapter`, () => {
    const alone = [
      "connects: the browser, its default context and its capabilities",
      "ends held navigables when the browser dies"
    ]
    const { fixture, prepare } = sharedConnection(backend, alone)
    // The real clock: these tests wait on a real browser.
    layer(fixture, { excludeTestServices: true })(
      (it) => {
        it.effect("connects: the browser, its default context and its capabilities", () =>
          Effect.gen(function*() {
            const world = yield* launched(backend)
            assert.include(["cdp", "bidi", "webkit"], world.adapter.info.protocol)
            const added = yield* world.facts.when("UserContextAdded", (fact) => fact.isDefault)
            assert.strictEqual(added.context, world.adapter.defaultContext)
            const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
            assert.isTrue(capabilities.has("userContexts"))
            // The browser's own first tab is adopted into the default context, which exists before it
            const adopted = yield* world.facts.when("PageAdded", (fact) => fact.origin._tag === "Adopted")
            assert.strictEqual(adopted.context, world.adapter.defaultContext)
            assert.isFalse(world.facts.all("UserContextAdded").some((fact) => !fact.isDefault))
          }), timeout)

        it.effect("creates a page: added, its initial document, then ready", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { context, page } = yield* world.newPage
            const added = yield* world.facts.when("PageAdded", (fact) => fact.page === page)
            assert.strictEqual(added.context, context)
            assert.deepStrictEqual(added.origin, { _tag: "Created" })
            const initial = yield* world.facts.when("DocumentCommitted", (fact) => fact.navigable === page)
            assert.strictEqual(initial.url, "about:blank")
            assert.strictEqual(initial.createdBy._tag, "InitialBlank")
            yield* world.facts.when("PageReady", (fact) => fact.page === page)
          }), timeout)

        it.effect(
          "navigates: started, request and response, committed, realm, readiness",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const url = `${world.site.origin}/hello`
              const { navigation, outcome } = yield* goto(world, page, url)
              const started = yield* world.facts.when("NavigationStarted", (fact) => fact.navigation === navigation)
              assert.strictEqual(started.navigable, page)
              assert.strictEqual(started.initiatedAs, "crossDocument")
              assert(outcome._tag === "Committed", `outcome ${outcome._tag}`)
              const committed = yield* world.facts.when(
                "DocumentCommitted",
                (fact) => fact.document === outcome.document
              )
              assert.strictEqual(committed.url, url)
              assert.deepStrictEqual(committed.createdBy, { _tag: "Navigation", navigation })
              assert(Option.isSome(outcome.response), "the document's response")
              const response = yield* world.facts.when(
                "ResponseReceived",
                (fact) => fact.response.hop === outcome.response.pipe(Option.getOrThrow)
              )
              assert.strictEqual(response.response.status, 200)
              const request = yield* world.facts.when(
                "RequestSent",
                (fact) => fact.request.hop === response.response.hop
              )
              assert.strictEqual(request.request.resourceType, "document")
              assert.deepInclude(request.request.initiator, { _tag: "Document", navigable: page })
              yield* world.facts.when(
                "DocumentReadiness",
                (fact) => fact.document === outcome.document && fact.readiness === "complete"
              )
              assert.strictEqual(yield* evaluate(world, page, "() => document.title"), "/hello")
            }),
          timeout
        )

        it.effect("reports an EventSource's request with the eventSource resource type", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/hello`)
            const url = `${world.site.origin}/events?${crypto.randomUUID()}`
            yield* evaluate(world, page, `() => { window.source = new EventSource(${JSON.stringify(url)}) }`)
            const sent = yield* world.facts.when("RequestSent", (fact) => fact.request.url === url)
            assert.strictEqual(sent.request.resourceType, "eventSource")
            yield* evaluate(world, page, "() => window.source.close()")
          }), timeout)

        it.effect(
          "ends a document's request as aborted when the next commit cuts its load off",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const query = `?${crypto.randomUUID()}`
              // The server sends the document's whole body and holds back its response's end
              const { outcome } = yield* goto(world, page, `${world.site.origin}/unended${query}`)
              assert(outcome._tag === "Committed", `outcome ${outcome._tag}`)
              const hop = Option.getOrThrow(outcome.response)
              yield* goto(world, page, `${world.site.origin}/hello`)
              // Each backend words the abort its own way: net::ERR_ABORTED, NS_BINDING_ABORTED, Load request cancelled
              const failed = yield* world.facts.when("RequestFailed", (fact) => fact.hop === hop)
              assert.isAbove(failed.error.length, 0)
              yield* Effect.promise(() => fetch(`${world.site.origin}/end${query}`))
            }),
          timeout
        )

        it.effect(
          "ends a navigation another command replaces before its response as superseded by that one",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const query = `?${crypto.randomUUID()}`
              // The server answers the first document nothing until the case ends
              yield* Effect.addFinalizer(() => Effect.promise(() => fetch(`${world.site.origin}/end${query}`)))
              // Chromium answers a navigate command only once the document's response starts
              yield* world.adapter.navigate(page, `${world.site.origin}/stalled${query}`, {
                referrer: Option.none(),
                referrerPolicy: Option.none()
              }).pipe(Effect.ignore, Effect.forkScoped)
              const first = yield* world.facts.when(
                "NavigationStarted",
                (fact) => fact.navigable === page && fact.url.endsWith(`/stalled${query}`)
              )
              yield* world.facts.when("RequestSent", (fact) => fact.request.url.endsWith(`/stalled${query}`))
              const next = yield* goto(world, page, `${world.site.origin}/hello`)
              assert.strictEqual(next.outcome._tag, "Committed")
              const ended = yield* world.facts.when("NavigationEnded", (fact) => fact.navigation === first.navigation)
              assert.deepStrictEqual(ended.outcome, { _tag: "Superseded", by: next.navigation })
            }),
          timeout
        )

        it.effect("reports same-document navigations with the document they changed", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            if (!(yield* supports(world, "navigation.sameDocument"))) {
              return
            }
            const { page } = yield* world.newPage
            const { outcome } = yield* goto(world, page, `${world.site.origin}/hello`)
            assert(outcome._tag === "Committed")
            yield* evaluate(world, page, "() => { location.hash = 'there' }")
            const changed = yield* world.facts.when("DocumentUrlChanged", (fact) => fact.document === outcome.document)
            assert.strictEqual(changed.url, `${world.site.origin}/hello#there`)
            assert.strictEqual(changed.via, "fragment")
            const ended = yield* world.facts.when("NavigationEnded", (fact) => fact.navigation === changed.navigation)
            assert.deepStrictEqual(ended.outcome, { _tag: "SameDocument", document: outcome.document, via: "fragment" })
            yield* evaluate(world, page, "() => history.pushState({}, '', '/pushed')")
            const pushed = yield* world.facts.when("DocumentUrlChanged", (fact) => fact.via === "historyApi")
            assert.strictEqual(pushed.url, `${world.site.origin}/pushed`)
          }), timeout)

        it.effect("reports navigations that keep the old document: no content, failure", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/hello`)
            const noContent = yield* goto(world, page, `${world.site.origin}/204`)
            assert(noContent.outcome._tag === "NoContent", String(noContent.outcome._tag))
            assert.strictEqual(noContent.outcome.status, 204)
            // The response's hop, which a goto that accepts no content returns
            assert(Option.isSome(noContent.outcome.response), "the 204's hop")
            const refused = yield* goto(world, page, "http://127.0.0.1:9/refused")
            assert.strictEqual(refused.outcome._tag, "Failed")
          }), timeout)

        it.effect(
          "navigates again at once after a failure: the error page doesn't replace the next navigation",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const refused = yield* goto(world, page, "http://127.0.0.1:9/refused")
              assert.strictEqual(refused.outcome._tag, "Failed")
              const next = yield* goto(world, page, `${world.site.origin}/hello`)
              const navigations = world.facts.facts.filter((fact) =>
                fact._tag === "NavigationStarted" || fact._tag === "NavigationEnded" ||
                fact._tag === "DocumentCommitted"
              )
              assert.strictEqual(next.outcome._tag, "Committed", JSON.stringify(navigations, null, 1))
              // An error page is the failed navigation's document, never a navigation of its own
              const started = world.facts.all("NavigationStarted").filter((fact) => fact.navigable === page)
              assert.deepStrictEqual(
                started.map((fact) => fact.navigation),
                [refused.navigation, next.navigation],
                JSON.stringify(started)
              )
              for (const committed of world.facts.all("DocumentCommitted")) {
                if (committed.createdBy._tag === "ErrorPage") {
                  assert.strictEqual(committed.createdBy.navigation, refused.navigation)
                }
              }
            }),
          timeout
        )

        it.effect(
          "fails a navigation to a site whose certificate isn't trusted, at the URL it was going to",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              const { page } = yield* world.newPage
              const { origin } = yield* tlsSite
              const url = `${origin}/secure`
              const { navigation, outcome } = yield* goto(world, page, url)
              const started = world.facts.all("NavigationStarted").find((fact) => fact.navigation === navigation)
              // Where it was going, never an error page's own URL (QUIRKS.md, Q2)
              assert.strictEqual(started?.url, url, JSON.stringify(started))
              assert.strictEqual(outcome._tag, "Failed", JSON.stringify(outcome))
            }),
          timeout
        )

        it.effect(
          "reloads, and moves through history: back, forward, and nowhere past the end",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const first = yield* goto(world, page, `${world.site.origin}/hello`)
              assert(first.outcome._tag === "Committed")
              yield* goto(world, page, `${world.site.origin}/json`)
              const ended = Effect.fnUntraced(
                function*(navigation: PageNavigation.Id, initiatedAs: Adapter.InitiatedAs) {
                  const started = yield* world.facts.when("NavigationStarted", (fact) => fact.navigation === navigation)
                  assert.strictEqual(started.initiatedAs, initiatedAs)
                  return yield* world.facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
                }
              )
              const urlOf = (outcome: Adapter.NavigationOutcome) => {
                assert(
                  outcome._tag === "Committed" || outcome._tag === "Restored",
                  `a history navigation commits or restores, not ${outcome._tag}`
                )
                return world.facts.all("DocumentCommitted").find((fact) => fact.document === outcome.document)?.url
              }
              if (yield* supports(world, "navigation.traverse")) {
                const back = yield* world.adapter.traverse(page, -1)
                assert(Option.isSome(back), "there is an entry before")
                const backOutcome = (yield* ended(back.value, "traversal")).outcome
                assert.strictEqual(urlOf(backOutcome), `${world.site.origin}/hello`)
                const forward = yield* world.adapter.traverse(page, 1)
                assert(Option.isSome(forward), "there is an entry after")
                assert.strictEqual(
                  urlOf((yield* ended(forward.value, "traversal")).outcome),
                  `${world.site.origin}/json`
                )
                assert.isTrue(Option.isNone(yield* world.adapter.traverse(page, 1)), "nothing after the last entry")
              } else {
                const refused = yield* Effect.flip(world.adapter.traverse(page, -1))
                assert.deepInclude(refused.reason, { _tag: "Unsupported", capability: "navigation.traverse" })
              }
              const reload = yield* world.adapter.reload(page, { ignoreCache: false })
              const reloaded = (yield* ended(reload, "reload")).outcome
              assert(reloaded._tag === "Committed", `a reload commits, not ${reloaded._tag}`)
              assert.strictEqual(urlOf(reloaded), `${world.site.origin}/json`)
            }),
          timeout
        )

        it.effect(
          "gives a document traversal restores from the back/forward cache its realm, back and forward",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              if (!(yield* supports(world, "navigation.traverse"))) {
                return
              }
              const { page } = yield* world.newPage
              yield* gotoLoaded(world, page, `${world.site.origin}/hello`)
              // Still on the window only when the cache restores the document itself
              yield* evaluate(world, page, "() => { window.__kept = 1; return true }")
              yield* gotoLoaded(world, page, `${world.site.origin}/child`)
              yield* evaluate(world, page, "() => { window.__kept = 2; return true }")
              for (const [delta, path, kept] of [[-1, "/hello", 1], [1, "/child", 2]] as const) {
                const navigation = yield* world.adapter.traverse(page, delta)
                assert(Option.isSome(navigation), "there is an entry")
                const { outcome } = yield* world.facts.when(
                  "NavigationEnded",
                  (fact) => fact.navigation === navigation.value
                )
                assert(outcome._tag === "Committed" || outcome._tag === "Restored", `outcome ${outcome._tag}`)
                assert.strictEqual(yield* evaluate(world, page, "() => location.pathname"), path)
                if (outcome._tag === "Restored") {
                  assert.strictEqual(yield* evaluate(world, page, "() => window.__kept"), kept)
                }
              }
            }),
          timeout
        )

        it.effect("commits a document the page itself goes back and forward to", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            // Stock WebKit, which refuses traversal, also reports one the page starts under the URL it leaves
            if (!(yield* supports(world, "navigation.traverse"))) {
              return
            }
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/hello`)
            yield* gotoLoaded(world, page, `${world.site.origin}/child`)
            for (const [delta, path] of [[-1, "/hello"], [1, "/child"]] as const) {
              const ended = world.facts.all("NavigationEnded").length
              yield* evaluate(world, page, `() => { setTimeout(() => history.go(${delta})); return true }`)
              const { outcome } = yield* world.facts.when(
                "NavigationEnded",
                () => world.facts.all("NavigationEnded").length > ended
              )
              assert(outcome._tag === "Committed" || outcome._tag === "Restored", `outcome ${outcome._tag}`)
              assert.strictEqual(yield* evaluate(world, page, "() => location.pathname"), path)
            }
          }), timeout)

        it.effect(
          "says what served each response: the network, the cache, a service worker, a route",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
              // Where a cache and a service worker look alike, the capability says so
              const entry = capabilities.entries.find((entry) => entry.name === "network.servedBy")
              const precise = entry?.status === "supported"
              const { context, page } = yield* world.newPage
              const script = `${world.site.origin}/cached.js`
              yield* goto(world, page, `${world.site.origin}/cache`)
              const fresh = yield* world.facts.when("ResponseReceived", (fact) => fact.response.url === script)
              assert.strictEqual(fresh.response.servedBy, "network")
              yield* goto(world, page, `${world.site.origin}/cache?again`)
              const cached = yield* world.facts.when(
                "ResponseReceived",
                (fact) => fact.response.url === script && fact.response.hop !== fresh.response.hop
              )
              assert.strictEqual(cached.response.servedBy, precise ? "cache" : "cacheOrServiceWorker")
              // A route first, on a page no worker controls: WebKit's intercepts don't see a controlled page's requests
              yield* world.adapter.declare(
                { _tag: "UserContext", context },
                { _tag: "Intercept", patterns: [`${world.site.origin}/json`], phases: ["request"] }
              )
              const routed = yield* evaluate(world, page, "() => fetch('/json').then((r) => r.text())").pipe(
                Effect.forkChild
              )
              const paused = yield* world.facts.when(
                "ObligationOpened",
                (fact) => fact.subject._tag === "PausedRequest"
              )
              yield* world.adapter.resolve(paused.obligation, {
                _tag: "Fulfill",
                status: 200,
                headers: { "content-type": "text/plain" },
                body: new TextEncoder().encode("from the route")
              })
              assert.strictEqual(yield* Fiber.join(routed), "from the route")
              const fromRoute = yield* world.facts.when(
                "ResponseReceived",
                (fact) => fact.response.url === `${world.site.origin}/json`
              )
              assert.strictEqual(fromRoute.response.servedBy, "route")
              const collection = yield* Scope.make()
              yield* world.adapter.declare(
                { _tag: "Page", page },
                { _tag: "BodyCollection", bodies: ["response"], maxBytes: 1024 * 1024 }
              ).pipe(Scope.provide(collection))
              yield* gotoLoaded(world, page, `${world.site.origin}/sw`)
              assert.isTrue(yield* evaluate(world, page, "() => window.controlled"), "the page is controlled")
              assert.strictEqual(
                yield* evaluate(world, page, "() => fetch('/from-sw').then((r) => r.text())"),
                "made by the worker"
              )
              const fromWorker = yield* world.facts.when(
                "ResponseReceived",
                (fact) => fact.response.url === `${world.site.origin}/from-sw`
              )
              assert.strictEqual(fromWorker.response.servedBy, precise ? "serviceWorker" : "cacheOrServiceWorker")
              yield* world.facts.when("RequestFinished", (fact) => fact.hop === fromWorker.response.hop)
              assert.strictEqual(
                new TextDecoder().decode(yield* world.adapter.responseBody(fromWorker.response.hop)),
                "made by the worker"
              )
              // A body over the collection's limit is refused as over it, or handed over whole for the caller to refuse
              yield* Scope.close(collection, Exit.void)
              yield* world.adapter.declare(
                { _tag: "Page", page },
                { _tag: "BodyCollection", bodies: ["response"], maxBytes: 8 }
              )
              yield* evaluate(world, page, "() => fetch('/from-sw?over').then((r) => r.text())")
              const over = yield* world.facts.when(
                "ResponseReceived",
                (fact) => fact.response.url === `${world.site.origin}/from-sw?over`
              )
              yield* world.facts.when("RequestFinished", (fact) => fact.hop === over.response.hop)
              const read = yield* Effect.exit(world.adapter.responseBody(over.response.hop))
              if (Exit.isSuccess(read)) {
                assert.strictEqual(read.value.length, 18)
              } else {
                const error = Cause.squash(read.cause)
                assert.deepInclude(
                  (error as Adapter.AdapterError).reason,
                  { capability: "body.overLimit" },
                  String(error)
                )
              }
            }),
          timeout
        )

        it.effect(
          "reports a replaced document's realm removed before or after the document ends, as each backend does",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              yield* goto(world, page, `${world.site.origin}/frames`)
              const frames = yield* Effect.all([
                world.facts.next((fact): fact is Extract<Adapter.Fact, { _tag: "FrameAdded" }> =>
                  fact._tag === "FrameAdded" && fact.parent === page
                ),
                world.facts.next((fact): fact is Extract<Adapter.Fact, { _tag: "FrameAdded" }> =>
                  fact._tag === "FrameAdded" && fact.parent === page &&
                  world.facts.all("FrameAdded").filter((other) => other.parent === page).indexOf(fact) === 1
                )
              ])
              for (const frame of frames) {
                yield* world.facts.when(
                  "DocumentCommitted",
                  (fact) => fact.navigable === frame.frame && fact.url.endsWith("/child")
                )
              }
              const navigables = [
                page,
                ...frames.map((frame) => frame.frame)
              ]
              const realms = yield* Effect.forEach(navigables, (navigable) => mainRealm(world, navigable))
              // A cross-document navigation replaces the page's document and ends its frames' documents with it.
              yield* goto(world, page, `${world.site.origin}/hello`)
              const replacement = world.facts.all("DocumentCommitted").findLast((fact) => fact.navigable === page)!
              const ends = yield* Effect.forEach(
                navigables,
                (navigable, index): Effect.Effect<Adapter.Fact> =>
                  index === 0
                    ? Effect.succeed(replacement)
                    : world.facts.when("NavigableRemoved", (fact) => fact.navigable === navigable)
              )
              const removals = yield* Effect.forEach(
                realms,
                (realm) => world.facts.when("RealmRemoved", (fact) => fact.realm === realm)
              )
              // Whether the model still holds the document when its realm is reported gone: a call in the realm
              // that fails there sees a live document.
              const gap = removals.map((removal, index) =>
                world.facts.facts.indexOf(removal) < world.facts.facts.indexOf(ends[index]!)
              )
              assert.deepStrictEqual(
                gap,
                world.adapter.info.protocol === "webkit" ? [false, true, true] : [true, true, true]
              )
            }),
          timeout
        )

        it.effect("follows a redirect as hops of one request", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            const { outcome } = yield* goto(world, page, `${world.site.origin}/redirect`)
            assert(outcome._tag === "Committed")
            const committed = yield* world.facts.when("DocumentCommitted", (fact) => fact.document === outcome.document)
            assert.strictEqual(committed.url, `${world.site.origin}/landed`)
            const hop = Option.getOrThrow(outcome.response)
            assert.match(hop, /\.1$/, "the second hop")
            const first = yield* world.facts.when(
              "ResponseReceived",
              (fact) => fact.response.hop === hop.replace(/\.1$/, ".0")
            )
            assert.strictEqual(first.response.status, 302)
            // Each hop is dated by its own request event, on the browser's wall clock
            const [started, redirected] = yield* Effect.all([
              world.facts.when("RequestSent", (fact) => fact.request.hop === first.response.hop),
              world.facts.when("RequestSent", (fact) => fact.request.hop === hop)
            ])
            assert.isAtLeast(redirected.request.wallTime, started.request.wallTime)
            assert.isBelow(Math.abs(Date.now() - started.request.wallTime), 60_000)
            // The first hop's id is still the adapter's: asked for its body, it says it was a redirect (Q39)
            const refused = yield* world.adapter.responseBody(first.response.hop).pipe(Effect.flip)
            assert.deepInclude(refused.reason, { _tag: "Unsupported", capability: "body.redirect" })
          }), timeout)

        it.effect(
          "tracks frames, in process and out, and ends the children of a replaced document",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              yield* goto(world, page, `${world.site.origin}/frames`)
              const frames = yield* Effect.all([
                world.facts.when("FrameAdded", (fact) => fact.parent === page),
                world.facts.next((fact): fact is Extract<Adapter.Fact, { _tag: "FrameAdded" }> =>
                  fact._tag === "FrameAdded" && fact.parent === page &&
                  world.facts.all("FrameAdded").filter((other) => other.parent === page).indexOf(fact) === 1
                )
              ])
              for (const frame of frames) {
                yield* world.facts.when(
                  "DocumentCommitted",
                  (fact) => fact.navigable === frame.frame && fact.url.endsWith("/child")
                )
                yield* mainRealm(world, frame.frame)
              }
              const urls: Array<string> = frames.map((frame) =>
                world.facts.all("DocumentCommitted").findLast((fact) => fact.navigable === frame.frame)!.url
              )
              assert.sameMembers(urls, [`${world.site.origin}/child`, `${world.site.crossSite}/child`])
              // The cross-site frame is evaluated in its own process
              const crossSite = frames[urls.indexOf(`${world.site.crossSite}/child`)]!.frame
              assert.strictEqual(
                yield* evaluate(world, crossSite, "() => location.host"),
                new URL(world.site.crossSite).host
              )
              yield* evaluate(world, page, "() => document.querySelector('iframe').remove()")
              const removed = yield* world.facts.when(
                "NavigableRemoved",
                (fact) => frames.some((frame) => frame.frame === fact.navigable)
              )
              assert.deepStrictEqual(removed.reason, new Target.FrameDetached({}))
              yield* goto(world, page, `${world.site.origin}/hello`)
              for (const frame of frames) {
                yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === frame.frame)
              }
            }),
          timeout
        )

        it.effect("runs init scripts before author scripts, in pages and their popups", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            const { context, page } = yield* world.newPage
            yield* world.adapter.declare(
              { _tag: "UserContext", context },
              {
                _tag: "InitScript",
                source: "window.fromInit = 'yes'",
                world: { _tag: "Main" },
                phase: "user",
                workers: false,
                timing: "beforeAuthorScript",
                after: []
              }
            )
            yield* gotoLoaded(world, page, `${world.site.origin}/init`)
            assert.strictEqual(yield* evaluate(world, page, "() => window.seenByAuthor"), "string")
            const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
            if (!capabilities.has("pauseOnStart.popups")) {
              return
            }
            yield* evaluate(world, page, `() => { window.open("/init") }`, true)
            const popup = yield* world.facts.when("PageAdded", (fact) => fact.origin._tag === "Opened")
            assert.deepStrictEqual(popup.origin, { _tag: "Opened", opener: Option.some(page) })
            assert.strictEqual(popup.kind, "popup")
            yield* world.facts.when("PageReady", (fact) => fact.page === popup.page)
            yield* world.facts.when(
              "DocumentCommitted",
              (fact) => fact.navigable === popup.page && fact.url.endsWith("/init")
            )
            yield* world.facts.when(
              "DocumentReadiness",
              (fact) =>
                world.facts.all("DocumentCommitted").some((committed) =>
                  committed.document === fact.document && committed.navigable === popup.page &&
                  committed.url.endsWith("/init")
                ) && fact.readiness === "complete"
            )
            assert.strictEqual(yield* evaluate(world, popup.page, "() => window.seenByAuthor"), "string")
          }), timeout)

        it.effect("evaluates: reads a thenable's then getter once", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/form`)
            assert.strictEqual(
              yield* evaluate(
                world,
                page,
                `() => {
                let reads = 0
                return {
                  get then() {
                    if (++reads !== 1) throw new Error('then read twice')
                    return resolve => resolve(42)
                  }
                }
              }`
              ),
              42
            )
          }), timeout)

        it.effect("evaluates: awaiting preserves a strict function's receiver", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/form`)
            const realm = yield* mainRealm(world, page)
            const call = {
              functionDeclaration: "function() { 'use strict'; return this === undefined }",
              arguments: [],
              result: "value" as const,
              userActivation: false
            }
            const immediate = yield* world.adapter.evaluate(realm, { ...call, awaitPromise: false })
            const awaited = yield* world.adapter.evaluate(realm, { ...call, awaitPromise: true })
            assert.strictEqual(immediate._tag, "Value")
            assert.deepStrictEqual(awaited, immediate)
          }), timeout)

        it.effect("evaluates: awaiting preserves global variable lookup", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/form`)
            yield* evaluate(world, page, "() => { globalThis.__strider_argument_0 = 42 }")
            const realm = yield* mainRealm(world, page)
            const result = yield* world.adapter.evaluate(realm, {
              functionDeclaration: "() => __strider_argument_0",
              arguments: [{ _tag: "Value", value: { type: "number", value: 9 } }],
              awaitPromise: true,
              result: "value",
              userActivation: false
            })
            assert.deepStrictEqual(result, { _tag: "Value", value: { type: "number", value: 42 } })
          }), timeout)

        it.effect("evaluates: values, exceptions, handles and nodes", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/form`)
            assert.deepStrictEqual(
              yield* evaluate(
                world,
                page,
                "() => [1, 'two', NaN, null, undefined, true, { a: [1, 2] }, new Map([['k', 3]])]"
              ),
              [1, "two", NaN, null, undefined, true, { a: [1, 2] }, { k: 3 }]
            )
            assert.strictEqual(yield* evaluate(world, page, "async () => { await null; return 7 }"), 7)
            const realm = yield* mainRealm(world, page)
            const thrown = yield* world.adapter.evaluate(realm, {
              functionDeclaration: "() => { throw new RangeError('out of range') }",
              arguments: [],
              awaitPromise: true,
              result: "value",
              userActivation: false
            })
            assert(thrown._tag === "Exception")
            assert.include(thrown.text, "out of range")
            const thrownNegativeZero = yield* world.adapter.evaluate(realm, {
              functionDeclaration: "() => { throw -0 }",
              arguments: [],
              awaitPromise: false,
              result: "value",
              userActivation: false
            })
            assert(thrownNegativeZero._tag === "Exception")
            assert.deepStrictEqual(thrownNegativeZero.exception, { type: "number", value: "-0" })
            const node = yield* world.adapter.evaluate(realm, {
              functionDeclaration: "() => document.querySelector('#f')",
              arguments: [],
              awaitPromise: false,
              result: "value",
              userActivation: false
            })
            assert(node._tag === "Value" && node.value.type === "node")
            assert.isDefined(node.value.node, "a node binding")
            const handle = yield* world.adapter.evaluate(realm, {
              functionDeclaration: "() => ({ count: 41 })",
              arguments: [],
              awaitPromise: false,
              result: "handle",
              userActivation: false
            })
            assert(handle._tag === "Value" && handle.value.type === "object" && handle.value.handle !== undefined)
            const incremented = yield* world.adapter.evaluate(realm, {
              functionDeclaration: "(object, by) => object.count + by",
              arguments: [
                { _tag: "Handle", handle: handle.value.handle },
                { _tag: "Value", value: { type: "number", value: 1 } }
              ],
              awaitPromise: false,
              result: "value",
              userActivation: false
            })
            assert.deepStrictEqual(incremented, { _tag: "Value", value: { type: "number", value: 42 } })
            yield* world.adapter.releaseHandles([handle.value.handle])
            const primitives: ReadonlyArray<readonly [string, Adapter.RemoteValue]> = [
              ["Infinity", { type: "number", value: "Infinity" }],
              ["-Infinity", { type: "number", value: "-Infinity" }],
              ["NaN", { type: "number", value: "NaN" }],
              ["-0", { type: "number", value: "-0" }],
              ["7n", { type: "bigint", value: "7" }],
              ["null", { type: "null" }],
              ["undefined", { type: "undefined" }]
            ]
            for (const [source, expected] of primitives) {
              const held = yield* world.adapter.evaluate(realm, {
                functionDeclaration: `() => ${source}`,
                arguments: [],
                awaitPromise: false,
                result: "handle",
                userActivation: false
              })
              assert(held._tag === "Value", source)
              assert.deepStrictEqual(held.value, expected, source)
              const same = yield* world.adapter.evaluate(realm, {
                functionDeclaration: `(held) => Object.is(held, ${source})`,
                arguments: [{ _tag: "Value", value: held.value }],
                awaitPromise: false,
                result: "value",
                userActivation: false
              })
              assert.deepStrictEqual(same, { _tag: "Value", value: { type: "boolean", value: true } }, source)
            }
            // Probe 20: activation during the call is what every backend grants; Chromium also keeps it sticky
            assert.isFalse(yield* evaluate(world, page, "() => navigator.userActivation.isActive"))
            assert.isTrue(yield* evaluate(world, page, "() => navigator.userActivation.isActive", true))
          }), timeout)

        it.effect("dispatches input: a click and typing", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/form`)
            const box = (yield* evaluate(
              world,
              page,
              "() => { const r = document.querySelector('#b').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] }"
            )) as [number, number]
            const none = { alt: false, control: false, meta: false, shift: false }
            yield* world.adapter.dispatchInput(page, [
              {
                _tag: "Mouse",
                type: "move",
                x: box[0],
                y: box[1],
                button: "none",
                clickCount: 0,
                modifiers: none,
                buttons: 0
              },
              {
                _tag: "Mouse",
                type: "down",
                x: box[0],
                y: box[1],
                button: "left",
                clickCount: 1,
                modifiers: none,
                buttons: 1
              },
              {
                _tag: "Mouse",
                type: "up",
                x: box[0],
                y: box[1],
                button: "left",
                clickCount: 1,
                modifiers: none,
                buttons: 0
              }
            ])
            assert.strictEqual(yield* evaluate(world, page, "() => window.clicked"), 1)
            yield* evaluate(world, page, "() => document.querySelector('#t').focus()")
            yield* world.adapter.dispatchInput(page, [
              {
                _tag: "Key",
                type: "down",
                key: "h",
                code: "KeyH",
                text: Option.some("h"),
                modifiers: none,
                autoRepeat: false
              },
              {
                _tag: "Key",
                type: "up",
                key: "h",
                code: "KeyH",
                text: Option.none(),
                modifiers: none,
                autoRepeat: false
              },
              // An adapter that doesn't insert text natively is never sent it: L1 inserts through the engine
              ...(world.adapter.textInsertion === "native" ? [{ _tag: "InsertText" as const, text: "éllo" }] : [])
            ])
            assert.strictEqual(
              yield* evaluate(world, page, "() => document.querySelector('#t').value"),
              world.adapter.textInsertion === "native" ? "héllo" : "h"
            )
          }), timeout)

        it.effect("carries the buttons held through a drag, and sends Enter as Enter", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/form`)
            yield* evaluate(
              world,
              page,
              "() => { window.seen = []; addEventListener('mousemove', (e) => seen.push('move ' + e.buttons)); addEventListener('keydown', (e) => seen.push(e.key + ' ' + e.code)) }"
            )
            const none = { alt: false, control: false, meta: false, shift: false }
            const mouse = (type: "move" | "down" | "up", x: number, buttons: number): Adapter.InputEvent => ({
              _tag: "Mouse",
              type,
              x,
              y: 5,
              button: type === "move" ? "none" : "left",
              clickCount: type === "move" ? 0 : 1,
              modifiers: none,
              buttons
            })
            // The buttons held are sent with each event, and kept between calls
            yield* world.adapter.dispatchInput(page, [mouse("move", 5, 0), mouse("down", 5, 1)])
            yield* world.adapter.dispatchInput(page, [mouse("move", 10, 1), mouse("move", 15, 1)])
            yield* world.adapter.dispatchInput(page, [mouse("up", 15, 0), mouse("move", 20, 0)])
            yield* evaluate(world, page, "() => document.querySelector('#t').focus()")
            // Enter is the main Enter key, not the numpad's
            yield* world.adapter.dispatchInput(page, [
              {
                _tag: "Key",
                type: "down",
                key: "Enter",
                code: "Enter",
                text: Option.some("\r"),
                modifiers: none,
                autoRepeat: false
              },
              {
                _tag: "Key",
                type: "up",
                key: "Enter",
                code: "Enter",
                text: Option.none(),
                modifiers: none,
                autoRepeat: false
              }
            ])
            assert.deepStrictEqual(yield* evaluate(world, page, "() => window.seen"), [
              "move 0",
              "move 1",
              "move 1",
              "move 0",
              "Enter Enter"
            ])
          }), timeout)

        it.effect(
          "names an iframe's frame, passes a node across worlds, and sends input into a frame",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child =
                `<body style="margin:0"><button style="position:absolute;left:10px;top:10px;width:60px;height:30px" onclick="parent.postMessage('clicked', '*')">x</button><script>parent.postMessage('loaded', '*')</script></body>`
              yield* goto(
                world,
                page,
                fixture(
                  world.site.origin,
                  `<body style="margin:0"><script>window.got = []; addEventListener('message', (e) => got.push(e.data))</script><iframe id="cross" src="${
                    fixture(world.site.crossSite, child)
                  }" style="position:absolute;left:100px;top:50px;width:200px;height:100px;border:5px solid red;padding:3px"></iframe></body>`
                )
              )
              const added = yield* world.facts.when("FrameAdded")
              yield* world.facts.when("DocumentCommitted", (fact) => fact.navigable === added.frame)
              const realm = yield* mainRealm(world, page)
              const loaded = Effect.flatMap(
                world.adapter.evaluate(realm, {
                  functionDeclaration: "() => window.got.includes('loaded')",
                  arguments: [],
                  awaitPromise: false,
                  result: "value",
                  userActivation: false
                }),
                (result) =>
                  result._tag === "Value" && json(result.value) === true
                    ? Effect.void
                    : Effect.fail("iframe child loaded message was not received")
              )
              yield* loaded.pipe(Effect.retry({ times: 50, schedule: Schedule.spaced("100 millis") }))
              const iframe = yield* world.adapter.evaluate(realm, {
                functionDeclaration: "() => document.getElementById('cross')",
                arguments: [],
                awaitPromise: false,
                result: "value",
                userActivation: false
              })
              assert(iframe._tag === "Value" && iframe.value.type === "node" && iframe.value.node !== undefined)
              // Every backend names the frame an iframe element holds, or says it can't
              const contentFrame = world.adapter.contentFrame(iframe.value.node)
              if (yield* supports(world, "frames.contentFrame")) {
                assert.deepStrictEqual(yield* contentFrame, Option.some(added.frame))
              } else {
                assert.deepInclude((yield* Effect.flip(contentFrame)).reason, {
                  _tag: "Unsupported",
                  capability: "frames.contentFrame"
                })
              }
              // A node returned from one world is an argument in another
              if (yield* supports(world, "isolatedWorlds")) {
                const committed = world.facts.all("DocumentCommitted").findLast((fact) => fact.navigable === page)!
                const isolated = yield* world.adapter.realm(committed.document, {
                  _tag: "Isolated",
                  name: "conformance"
                })
                const id = yield* world.adapter.evaluate(isolated, {
                  functionDeclaration: "(element) => element.id",
                  arguments: [{ _tag: "Node", node: iframe.value.node }],
                  awaitPromise: false,
                  result: "value",
                  userActivation: false
                })
                assert.deepStrictEqual(id, { _tag: "Value", value: { type: "string", value: "cross" } })
              }
              // Input aimed inside a cross-site frame reaches it, on every backend
              const none = { alt: false, control: false, meta: false, shift: false }
              const origin = { x: 100 + 5 + 3, y: 50 + 5 + 3 }
              const matrix = Matrix.translation(origin.x, origin.y)
              const x = origin.x + 40
              const y = origin.y + 25
              yield* world.adapter.dispatchInput(page, [
                { _tag: "Mouse", type: "move", x, y, button: "none", clickCount: 0, modifiers: none, buttons: 0 },
                { _tag: "Mouse", type: "down", x, y, button: "left", clickCount: 1, modifiers: none, buttons: 1 },
                { _tag: "Mouse", type: "up", x, y, button: "left", clickCount: 1, modifiers: none, buttons: 0 }
              ], { frame: added.frame, matrix, path: [{ frame: added.frame, matrix }] })
              const clicked = Effect.flatMap(
                world.adapter.evaluate(realm, {
                  functionDeclaration: "() => window.got.includes('clicked')",
                  arguments: [],
                  awaitPromise: false,
                  result: "value",
                  userActivation: false
                }),
                (result) =>
                  result._tag === "Value" && json(result.value) === true
                    ? Effect.void
                    : Effect.fail("iframe button clicked message was not received")
              )
              yield* clicked.pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("100 millis") }))
            }),
          timeout
        )

        it.effect(
          "names the focused element through closed shadow roots, or says it can't",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              yield* goto(world, page, `${world.site.origin}/fixture?html=${encodeURIComponent("<body></body>")}`)
              const realm = yield* mainRealm(world, page)
              yield* world.adapter.evaluate(realm, {
                functionDeclaration: focusNestedField,
                arguments: [],
                awaitPromise: false,
                result: "value",
                userActivation: false
              })
              const committed = world.facts.all("DocumentCommitted").findLast((fact) => fact.navigable === page)
              assert.isDefined(committed)
              const focused = world.adapter.focusedElement(committed.document, {
                _tag: "Isolated",
                name: "__strider_utility__"
              })
              if (world.adapter.textInsertion === "editingCommand") {
                assert.deepInclude((yield* Effect.flip(focused)).reason, { _tag: "Unsupported" })
                return
              }
              const found = yield* focused
              assert(Option.isSome(found))
              assert.strictEqual(found.value.localName, "input")
            }),
          timeout
        )

        it.effect("names the frame an object or embed element holds", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
            const child = (name: string) =>
              `<body data-name="${name}"><script>top.postMessage('${name}', '*')</script></body>`
            const cases = [
              ["object", "sameObject", world.site.origin],
              ["object", "crossObject", world.site.crossSite],
              ["embed", "sameEmbed", world.site.origin],
              ["embed", "crossEmbed", world.site.crossSite]
            ] as const
            const elements = cases.map(([tag, name, from]) => {
              const attribute = tag === "object" ? "data" : "src"
              return `<${tag} id="${name}" type="text/html" ${attribute}="${fixture(from, child(name))}">${
                tag === "object" ? "</object>" : ""
              }`
            }).join("")
            yield* goto(
              world,
              page,
              fixture(
                world.site.origin,
                `<script>window.got = []; addEventListener('message', (e) => got.push(e.data))</script>${elements}<object id="empty"></object>`
              )
            )
            const realm = yield* mainRealm(world, page)
            const run = (functionDeclaration: string) =>
              world.adapter.evaluate(realm, {
                functionDeclaration,
                arguments: [],
                awaitPromise: false,
                result: "value",
                userActivation: false
              })
            yield* run(`() => window.got.length === ${cases.length}`).pipe(
              Effect.filterOrFail(
                (result) => result._tag === "Value" && json(result.value) === true,
                () => "a child document did not load"
              ),
              Effect.retry({ times: 50, schedule: Schedule.spaced("100 millis") })
            )
            const contentFrame = Effect.fnUntraced(function*(id: string) {
              const element = yield* run(`() => document.getElementById('${id}')`)
              assert(element._tag === "Value" && element.value.type === "node" && element.value.node !== undefined)
              return yield* world.adapter.contentFrame(element.value.node)
            })
            if (!(yield* supports(world, "frames.contentFrame"))) {
              return
            }
            const capability = (yield* SubscriptionRef.get(world.adapter.capabilities)).entries.find((entry) =>
              entry.name === "frames.contentFrame"
            )?.status
            for (const [, name] of cases) {
              const exit = yield* Effect.result(contentFrame(name))
              if (Result.isFailure(exit)) {
                // A backend that names some frames only may refuse another site's embed, and says so
                assert.strictEqual(capability, "partial", String(exit.failure))
                assert.strictEqual(name, "crossEmbed", String(exit.failure))
                assert.deepInclude(exit.failure.reason, { _tag: "Unsupported", capability: "frames.contentFrame" })
                continue
              }
              assert(Option.isSome(exit.success), `${name} holds a frame`)
              const held = yield* mainRealm(world, exit.success.value)
              const shown = yield* world.adapter.evaluate(held, {
                functionDeclaration: "() => document.body.dataset.name",
                arguments: [],
                awaitPromise: false,
                result: "value",
                userActivation: false
              })
              assert.deepStrictEqual(shown, { _tag: "Value", value: { type: "string", value: name } })
            }
            // An object that shows no document holds no frame
            assert.deepStrictEqual(yield* contentFrame("empty"), Option.none())
          }), timeout)

        // The pointer crossing a cross-site frame's edge, either way or straight into another, updates both sides: the
        // document it leaves sees it leave, the one it enters sees it enter, and the parent's hover follows it to the
        // iframe element
        it.effect("moves the hover across cross-site frame edges in both documents", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
            const child = (name: string) =>
              `<!doctype html><body style="margin:0" data-name="${name}"><button style="position:absolute;left:0;top:0;width:100%;height:100%" onmouseenter="parent.postMessage('${name}:enter', '*')" onmouseleave="parent.postMessage('${name}:leave', '*')">${name}</button><script>parent.postMessage('${name}:loaded', '*')</script></body>`
            const iframe = (id: string, left: number, name: string) =>
              `<iframe id="${id}" src="${
                fixture(world.site.crossSite, child(name))
              }" style="position:absolute;left:${left}px;top:0;width:100px;height:60px;border:0"></iframe>`
            yield* goto(
              world,
              page,
              fixture(
                world.site.origin,
                `<!doctype html><body style="margin:0"><script>window.got = []; addEventListener('message', (e) => got.push(e.data)); for (const type of ['mouseover', 'mouseout', 'mouseenter', 'mouseleave']) document.addEventListener(type, (e) => { if (e.target.id) got.push(e.target.id + ':' + type) }, true)</script><div id="parent" style="position:absolute;left:0;top:0;width:80px;height:60px"></div>${
                  iframe("a", 100, "A")
                }${iframe("b", 220, "B")}</body>`
              )
            )
            const frameOf = Effect.fnUntraced(function*(name: string) {
              const marker = encodeURIComponent(`data-name="${name}"`)
              const committed = yield* world.facts.when(
                "DocumentCommitted",
                (fact) => fact.navigable !== page && fact.url.includes(marker)
              )
              return committed.navigable
            })
            const a = yield* frameOf("A")
            const b = yield* frameOf("B")
            yield* evaluate(
              world,
              page,
              "() => new Promise((resolve) => { const done = () => got.includes('A:loaded') && got.includes('B:loaded') && resolve(got.splice(0)); done(); addEventListener('message', done) })"
            )
            const none = { alt: false, control: false, meta: false, shift: false }
            const move = (x: number, y: number) =>
              ({
                _tag: "Mouse",
                type: "move",
                x,
                y,
                button: "none",
                clickCount: 0,
                modifiers: none,
                buttons: 0
              }) as const
            const into = (frame: Target.NavigableId, left: number) => {
              const origin = { x: left, y: 0 }
              const matrix = Matrix.translation(origin.x, origin.y)
              return { frame, matrix, path: [{ frame, matrix }] }
            }
            const state = Effect.gen(function*() {
              return {
                got: (yield* evaluate(world, page, "() => got.splice(0)")) as ReadonlyArray<string>,
                hover: yield* evaluate(
                  world,
                  page,
                  "() => [...document.querySelectorAll(':hover')].map((e) => e.id).filter(Boolean)"
                ),
                a: yield* evaluate(world, a, "() => document.querySelector('button').matches(':hover')"),
                b: yield* evaluate(world, b, "() => document.querySelector('button').matches(':hover')")
              }
            })
            const entry = (yield* SubscriptionRef.get(world.adapter.capabilities)).entries.find((each) =>
              each.name === "input.frameBoundaries"
            )
            assert.isDefined(entry)
            assert.notStrictEqual(entry.status, "unsupported")
            // Where the backend can't tell the page's documents of a crossing, the frames still see it, and the
            // parent sees nothing: its hover stays on its element, as no false leave is sent to it
            const full = entry.status === "supported"
            const crossed = (
              name: string,
              input: Effect.Effect<void, unknown>,
              frames: ReadonlyArray<string>,
              parent: ReadonlyArray<string>,
              hover: ReadonlyArray<string>,
              ab: readonly [boolean, boolean]
            ) => ({
              name,
              input,
              events: full ? [...parent, ...frames] : frames,
              hover: full ? hover : ["parent"],
              a: ab[0],
              b: ab[1]
            })
            // Each crossing's events, and the hover it leaves in the parent and in each frame, for input that names
            // its frame, as a locator's does, and then for input that names none, as the page's mouse sends it
            const toA = ["parent:mouseout", "parent:mouseleave", "a:mouseover", "a:mouseenter"]
            const toB = ["a:mouseout", "a:mouseleave", "b:mouseover", "b:mouseenter"]
            const back = ["b:mouseout", "b:mouseleave", "parent:mouseover", "parent:mouseenter"]
            const crossings = [
              {
                name: "to the parent's element",
                input: world.adapter.dispatchInput(page, [move(40, 30)]),
                events: ["parent:mouseover", "parent:mouseenter"],
                hover: ["parent"],
                a: false,
                b: false
              },
              ...([true, false] as const).flatMap((named) => {
                const how = named ? "naming its frame" : "naming no frame"
                return [
                  crossed(
                    `from the parent's element into frame A, ${how}`,
                    world.adapter.dispatchInput(page, [move(150, 30)], named ? into(a, 100) : undefined),
                    ["A:enter"],
                    toA,
                    ["a"],
                    [true, false]
                  ),
                  crossed(
                    `from frame A into frame B, ${how}`,
                    world.adapter.dispatchInput(page, [move(270, 30)], named ? into(b, 220) : undefined),
                    ["A:leave", "B:enter"],
                    toB,
                    ["b"],
                    [false, true]
                  ),
                  crossed(
                    `from frame B back to the parent's element, ${how}`,
                    world.adapter.dispatchInput(page, [move(40, 30)]),
                    ["B:leave"],
                    back,
                    ["parent"],
                    [false, false]
                  )
                ]
              })
            ]
            const failures: Array<string> = []
            for (const crossing of crossings) {
              yield* crossing.input
              const seen: Array<string> = []
              // Exactly the crossing's events, so a backend that starts sending the ones it couldn't fails here
              const settled = (current: Effect.Success<typeof state>) =>
                JSON.stringify([...seen].sort()) === JSON.stringify([...crossing.events].sort()) &&
                JSON.stringify(current.hover) === JSON.stringify(crossing.hover) && current.a === crossing.a &&
                current.b === crossing.b
              let last = yield* state
              seen.push(...last.got)
              for (let attempt = 0; attempt < 20 && !settled(last); attempt++) {
                yield* Effect.sleep("100 millis")
                last = yield* state
                seen.push(...last.got)
              }
              if (!settled(last)) {
                failures.push(
                  `${crossing.name}: events ${JSON.stringify(seen)}, parent :hover ${
                    JSON.stringify(last.hover)
                  }, A :hover ${last.a}, B :hover ${last.b}`
                )
              }
            }
            // Reuse A as the middle document: the nested child is cross-site relative to A, even though it
            // shares the top page's origin. Named input supplies every ancestor's viewport origin.
            const nestedUrl = fixture(world.site.origin, child("C").replaceAll("parent.postMessage", "top.postMessage"))
            yield* evaluate(
              world,
              a,
              `() => new Promise((resolve) => {
              for (const type of ['mouseover', 'mouseout', 'mouseenter', 'mouseleave']) {
                document.addEventListener(type, (e) => {
                  if (e.target.id === 'c') top.postMessage('c:' + type, '*')
                }, true)
              }
              const frame = document.createElement('iframe'); frame.id = 'c';
              frame.style = 'position:absolute;left:50px;top:0;width:50px;height:60px;border:0';
              frame.onload = () => resolve(true); frame.src = ${JSON.stringify(nestedUrl)};
              document.body.append(frame)
            })`
            )
            const c = yield* frameOf("C")
            yield* evaluate(
              world,
              page,
              "() => new Promise((resolve) => { const done = () => got.includes('C:loaded') && resolve(got.splice(0)); done(); addEventListener('message', done) })"
            )
            const nestedOrigin = { x: 150, y: 0 }
            const nested = {
              frame: c,
              matrix: Matrix.translation(nestedOrigin.x, nestedOrigin.y),
              path: [
                { frame: a, matrix: Matrix.translation(100, 0) },
                { frame: c, matrix: Matrix.translation(nestedOrigin.x, nestedOrigin.y) }
              ]
            }
            for (const named of [true, false]) {
              const how = named ? "naming its frame" : "naming no frame"
              for (
                const step of [
                  {
                    name: "enter middle",
                    x: 125,
                    frame: into(a, 100),
                    events: full ? [...toA, "A:enter"] : ["A:enter"],
                    a: true,
                    c: false,
                    middle: false,
                    hover: full ? ["a"] : ["parent"]
                  },
                  {
                    name: "enter nested",
                    x: 175,
                    frame: nested,
                    events: full ? ["A:leave", "c:mouseover", "c:mouseenter", "C:enter"] : ["C:enter"],
                    a: !full,
                    c: true,
                    middle: full,
                    hover: full ? ["a"] : ["parent"]
                  },
                  {
                    name: "leave nested and middle",
                    x: 40,
                    frame: undefined,
                    events: full
                      ? [
                        "C:leave",
                        "c:mouseout",
                        "c:mouseleave",
                        "a:mouseout",
                        "a:mouseleave",
                        "parent:mouseover",
                        "parent:mouseenter"
                      ]
                      : ["C:leave", "A:leave"],
                    a: false,
                    c: false,
                    middle: false,
                    hover: ["parent"]
                  }
                ]
              ) {
                yield* world.adapter.dispatchInput(page, [move(step.x, 30)], named ? step.frame : undefined)
                const seen: Array<string> = []
                const snapshot = Effect.gen(function*() {
                  const current = yield* state
                  seen.push(...current.got)
                  return {
                    events: [...seen].sort(),
                    hover: current.hover,
                    a: current.a,
                    c: yield* evaluate(world, c, "() => document.querySelector('button').matches(':hover')"),
                    middle: yield* evaluate(world, a, "() => document.querySelector('#c').matches(':hover')")
                  }
                })
                const expected = {
                  events: [...step.events].sort(),
                  hover: step.hover,
                  a: step.a,
                  c: step.c,
                  middle: step.middle
                }
                let actual = yield* snapshot
                for (let attempt = 0; attempt < 20 && JSON.stringify(actual) !== JSON.stringify(expected); attempt++) {
                  yield* Effect.sleep("100 millis")
                  actual = yield* snapshot
                }
                if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                  failures.push(
                    `${step.name}, ${how}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`
                  )
                }
              }
            }
            assert.deepStrictEqual(failures, [])
          }), timeout)

        // A document the pointer has left stays unhovered when its layout changes, though it shares a process with
        // the document the pointer went to: two frames of one site, then the page and a nested frame of its site
        it.effect("keeps a left document unhovered when its layout changes", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
            const child = (name: string) =>
              `<!doctype html><body style="margin:0" data-name="${name}"><button style="position:absolute;left:0;top:0;width:100%;height:100%">${name}</button><script>top.postMessage('${name}', '*')</script></body>`
            const iframe = (id: string, left: number, name: string) =>
              `<iframe id="${id}" src="${
                fixture(world.site.crossSite, child(name))
              }" style="position:absolute;left:${left}px;top:0;width:100px;height:60px;border:0"></iframe>`
            yield* goto(
              world,
              page,
              fixture(
                world.site.origin,
                `<!doctype html><body style="margin:0"><script>window.got = []; addEventListener('message', (e) => got.push(e.data))</script><div id="parent" style="position:absolute;left:0;top:0;width:80px;height:60px"></div>${
                  iframe("a", 100, "leftA")
                }${iframe("b", 220, "leftB")}</body>`
              )
            )
            const frameOf = Effect.fnUntraced(function*(name: string) {
              const marker = encodeURIComponent(`data-name="${name}"`)
              const committed = yield* world.facts.when(
                "DocumentCommitted",
                (fact) => fact.navigable !== page && fact.url.includes(marker)
              )
              return committed.navigable
            })
            const loadedFrames = (...names: ReadonlyArray<string>) =>
              evaluate(
                world,
                page,
                `() => new Promise((resolve) => { const done = () => ${
                  JSON.stringify(names)
                }.every((name) => got.includes(name)) && resolve(true); done(); addEventListener('message', done) })`
              )
            const a = yield* frameOf("leftA")
            const b = yield* frameOf("leftB")
            yield* loadedFrames("leftA", "leftB")
            const none = { alt: false, control: false, meta: false, shift: false }
            const move = (x: number) =>
              ({
                _tag: "Mouse",
                type: "move",
                x,
                y: 30,
                button: "none",
                clickCount: 0,
                modifiers: none,
                buttons: 0
              }) as const
            const into = (frame: Target.NavigableId, left: number) => {
              const matrix = Matrix.translation(left, 0)
              return { frame, matrix, path: [{ frame, matrix }] }
            }
            const hovered = (navigable: Target.NavigableId) =>
              evaluate(world, navigable, "() => document.querySelector('button').matches(':hover')")
            const arrived = (navigable: Target.NavigableId) =>
              hovered(navigable).pipe(
                Effect.filterOrFail((hover) => hover === true, () => "the pointer did not arrive"),
                Effect.retry({ times: 20, schedule: Schedule.spaced("100 millis") })
              )
            // Changes the element's height, and reports after two frames whether it is hovered again and how many
            // times the pointer was reported over it
            const relayout = (navigable: Target.NavigableId, selector: string) =>
              evaluate(
                world,
                navigable,
                `() => new Promise((resolve) => {
                  const element = document.querySelector('${selector}')
                  let pointerover = 0
                  element.addEventListener('pointerover', () => pointerover++)
                  element.style.height = '59px'
                  requestAnimationFrame(() => requestAnimationFrame(() =>
                    resolve({ hover: element.matches(':hover'), pointerover })))
                })`
              )
            const left = { hover: false, pointerover: 0 }

            // A's button fills A, so it also covers the point the pointer takes in B
            yield* world.adapter.dispatchInput(page, [move(150)], into(a, 100))
            yield* arrived(a)
            yield* world.adapter.dispatchInput(page, [move(270)], into(b, 220))
            yield* arrived(b)
            const frames = yield* relayout(a, "button")
            assert.strictEqual(yield* hovered(b), true, "B, which has the pointer")

            // The page's element covers the point the pointer takes in C, which is nested in A
            yield* evaluate(
              world,
              a,
              `() => new Promise((resolve) => {
                const frame = document.createElement('iframe'); frame.id = 'c';
                frame.style = 'position:absolute;left:50px;top:0;width:50px;height:60px;border:0';
                frame.onload = () => resolve(true); frame.src = ${
                  JSON.stringify(fixture(world.site.origin, child("leftC")))
                };
                document.body.append(frame)
              })`
            )
            const c = yield* frameOf("leftC")
            yield* loadedFrames("leftC")
            const nested = {
              frame: c,
              matrix: Matrix.translation(150, 0),
              path: [
                { frame: a, matrix: Matrix.translation(100, 0) },
                { frame: c, matrix: Matrix.translation(150, 0) }
              ]
            }
            yield* world.adapter.dispatchInput(page, [move(40)])
            yield* world.adapter.dispatchInput(page, [move(125)], into(a, 100))
            yield* world.adapter.dispatchInput(page, [move(175)], nested)
            yield* arrived(c)
            const top = yield* relayout(page, "#parent")
            assert.strictEqual(yield* hovered(c), true, "C, which has the pointer")

            const entry = (yield* SubscriptionRef.get(world.adapter.capabilities)).entries.find((each) =>
              each.name === "input.frameBoundaries"
            )
            assert.isDefined(entry)
            // Where the backend can't tell the page of a crossing, its hover stays on its element
            assert.deepStrictEqual(
              { a: frames, page: top },
              { a: left, page: entry.status === "supported" ? left : { hover: true, pointerover: 0 } }
            )
          }), timeout)

        it.effect(
          "sends input into a cross-site frame that has not drawn its first frame yet",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              // The child says it has loaded, then holds its main thread for a second, so it draws nothing
              // until after the input request below has started
              const child =
                `<body style="margin:0"><button style="position:absolute;left:10px;top:10px;width:60px;height:30px" onclick="parent.postMessage('clicked', '*')">x</button><script>parent.postMessage('loaded', '*'); const end = performance.now() + 1000; while (performance.now() < end) {}</script></body>`
              yield* goto(
                world,
                page,
                fixture(
                  world.site.origin,
                  `<body style="margin:0"><script>window.got = []; addEventListener('message', (e) => got.push(e.data))</script><iframe id="cross" src="${
                    fixture(world.site.crossSite, child)
                  }" style="position:absolute;left:100px;top:50px;width:200px;height:100px;border:5px solid red;padding:3px"></iframe></body>`
                )
              )
              const added = yield* world.facts.when("FrameAdded")
              const realm = yield* mainRealm(world, page)
              const loaded = yield* world.adapter.evaluate(realm, {
                functionDeclaration:
                  "() => window.got.includes('loaded') || new Promise((resolve) => addEventListener('message', (e) => { if (e.data === 'loaded') resolve(true) }))",
                arguments: [],
                awaitPromise: true,
                result: "value",
                userActivation: false
              })
              assert(loaded._tag === "Value" && json(loaded.value) === true)
              const none = { alt: false, control: false, meta: false, shift: false }
              const origin = { x: 100 + 5 + 3, y: 50 + 5 + 3 }
              const matrix = Matrix.translation(origin.x, origin.y)
              const x = origin.x + 40
              const y = origin.y + 25
              yield* world.adapter.dispatchInput(page, [
                { _tag: "Mouse", type: "move", x, y, button: "none", clickCount: 0, modifiers: none, buttons: 0 },
                { _tag: "Mouse", type: "down", x, y, button: "left", clickCount: 1, modifiers: none, buttons: 1 },
                { _tag: "Mouse", type: "up", x, y, button: "left", clickCount: 1, modifiers: none, buttons: 0 }
              ], { frame: added.frame, matrix, path: [{ frame: added.frame, matrix }] })
              const clicked = Effect.flatMap(
                world.adapter.evaluate(realm, {
                  functionDeclaration: "() => window.got.includes('clicked')",
                  arguments: [],
                  awaitPromise: false,
                  result: "value",
                  userActivation: false
                }),
                (result) =>
                  result._tag === "Value" && json(result.value) === true
                    ? Effect.void
                    : Effect.fail("iframe button clicked message was not received")
              )
              yield* clicked.pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("100 millis") }))
            }),
          timeout
        )

        it.effect(
          "sends input that names no frame into a cross-site frame that has not drawn its first frame yet",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              // The child says it has loaded, then holds its main thread for a second, so it draws nothing
              // until after the input below has been sent
              const child =
                `<body style="margin:0"><button style="position:absolute;left:10px;top:10px;width:60px;height:30px" onclick="parent.postMessage('clicked', '*')">x</button><script>parent.postMessage('loaded', '*'); const end = performance.now() + 1000; while (performance.now() < end) {}</script></body>`
              yield* goto(
                world,
                page,
                fixture(
                  world.site.origin,
                  `<body style="margin:0"><script>window.got = []; addEventListener('message', (e) => got.push(e.data))</script><iframe id="cross" src="${
                    fixture(world.site.crossSite, child)
                  }" style="position:absolute;left:100px;top:50px;width:200px;height:100px;border:5px solid red;padding:3px"></iframe></body>`
                )
              )
              // The iframe follows the script that sets `got`, so its addition says the script has run; the page's load
              // would wait for the child's busy script, and so for its first draw
              yield* world.facts.when("FrameAdded", (fact) => fact.parent === page)
              const realm = yield* mainRealm(world, page)
              const loaded = yield* world.adapter.evaluate(realm, {
                functionDeclaration:
                  "() => window.got.includes('loaded') || new Promise((resolve) => addEventListener('message', (e) => { if (e.data === 'loaded') resolve(true) }))",
                arguments: [],
                awaitPromise: true,
                result: "value",
                userActivation: false
              })
              assert(loaded._tag === "Value" && json(loaded.value) === true)
              // Pointer input that names no frame, one event a call, as page.mouse sends it
              const none = { alt: false, control: false, meta: false, shift: false }
              const x = 100 + 5 + 3 + 40
              const y = 50 + 5 + 3 + 25
              yield* world.adapter.dispatchInput(page, [
                { _tag: "Mouse", type: "move", x, y, button: "none", clickCount: 0, modifiers: none, buttons: 0 }
              ])
              yield* world.adapter.dispatchInput(page, [
                { _tag: "Mouse", type: "down", x, y, button: "left", clickCount: 1, modifiers: none, buttons: 1 }
              ])
              yield* world.adapter.dispatchInput(page, [
                { _tag: "Mouse", type: "up", x, y, button: "left", clickCount: 1, modifiers: none, buttons: 0 }
              ])
              const clicked = Effect.flatMap(
                world.adapter.evaluate(realm, {
                  functionDeclaration: "() => window.got.includes('clicked')",
                  arguments: [],
                  awaitPromise: false,
                  result: "value",
                  userActivation: false
                }),
                (result) =>
                  result._tag === "Value" && json(result.value) === true
                    ? Effect.void
                    : Effect.fail("iframe button clicked message was not received")
              )
              yield* clicked.pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("100 millis") }))
            }),
          timeout
        )

        // One page, two cross-site frames: a press in the first, which then detaches, and a press in the
        // second, which then navigates; after each, the release and the next click go to the page under the point
        it.effect(
          "continues frameless input after the pressed frame detaches or navigates",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child = (name: string) =>
                `<body style="margin:0;height:100vh"><script>addEventListener('mousedown',()=>parent.postMessage('${name} down','*'));parent.postMessage('${name} loaded','*')</script></body>`
              const frame = (id: string, top: number) =>
                `<iframe id="${id}" src="${
                  fixture(world.site.crossSite, child(id))
                }" style="position:absolute;left:100px;top:${top}px;width:200px;height:100px;border:0"></iframe>`
              yield* gotoLoaded(
                world,
                page,
                fixture(
                  world.site.origin,
                  `<body style="margin:0"><script>window.got=[];addEventListener('message',e=>got.push(e.data))</script><button style="position:absolute;left:10px;top:10px;width:50px;height:30px" onclick="window.clicked=true">parent</button>${
                    frame("gone", 50)
                  }${frame("moved", 200)}</body>`
                )
              )
              const message = (data: string) =>
                evaluate(
                  world,
                  page,
                  `() => got.includes('${data}') || new Promise(r=>addEventListener('message',e=>{if(e.data==='${data}')r(true)}))`
                )
              yield* message("gone loaded")
              yield* message("moved loaded")
              const none = { alt: false, control: false, meta: false, shift: false }
              const send = (type: "move" | "down" | "up", x: number, y: number, buttons: number) =>
                world.adapter.dispatchInput(page, [{
                  _tag: "Mouse",
                  type,
                  x,
                  y,
                  button: type === "move" ? "none" : "left",
                  clickCount: 1,
                  modifiers: none,
                  buttons
                }])
              const releaseAndClickParent = Effect.gen(function*() {
                yield* send("move", 20, 20, 1)
                yield* send("up", 20, 20, 0)
                yield* send("down", 20, 20, 1)
                yield* send("up", 20, 20, 0)
                assert.isTrue(
                  yield* evaluate(
                    world,
                    page,
                    "() => { const ok = window.clicked === true; window.clicked = false; return ok }"
                  )
                )
              })
              // The pressed frame detaches
              yield* send("move", 150, 80, 0)
              yield* send("down", 150, 80, 1)
              yield* message("gone down")
              yield* evaluate(world, page, "() => { gone.remove(); return true }")
              yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable !== page)
              yield* releaseAndClickParent
              // The pressed frame navigates
              yield* send("move", 150, 230, 0)
              yield* send("down", 150, 230, 1)
              yield* message("moved down")
              const next = fixture(world.site.origin, `<script>parent.postMessage('navigated','*')</script>`)
              yield* evaluate(world, page, `() => { moved.src = ${JSON.stringify(next)}; return true }`)
              yield* message("navigated")
              yield* releaseAndClickParent
            }),
          timeout
        )

        it.effect(
          "keeps a frameless release with the pressed cross-site frame in a shadow root but routes wheels by their point",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              const child =
                `<body style="margin:0;height:100vh"><script>addEventListener('mousedown', () => parent.postMessage('down', '*')); addEventListener('mouseup', () => parent.postMessage('up', '*')); addEventListener('wheel', (e) => { e.preventDefault(); parent.postMessage('child wheel', '*') }, { passive: false }); parent.postMessage('loaded', '*')</script></body>`
              yield* gotoLoaded(
                world,
                page,
                fixture(
                  world.site.origin,
                  `<body style="margin:0"><div id="host"></div><script>window.got = []; addEventListener('message', (e) => got.push(e.data)); addEventListener('mouseup', () => got.push('parent up')); addEventListener('wheel', (e) => { e.preventDefault(); got.push('parent wheel') }, { passive: false }); document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = ${
                    JSON.stringify(
                      `<iframe src="${
                        fixture(world.site.crossSite, child)
                      }" style="position:absolute;left:100px;top:50px;width:200px;height:100px;border:0"></iframe>`
                    ).replaceAll("<", "\\x3c")
                  }</script></body>`
                )
              )
              const realm = yield* mainRealm(world, page)
              const loaded = yield* world.adapter.evaluate(realm, {
                functionDeclaration:
                  "() => window.got.includes('loaded') || new Promise((resolve) => addEventListener('message', (e) => { if (e.data === 'loaded') resolve(true) }))",
                arguments: [],
                awaitPromise: true,
                result: "value",
                userActivation: false
              })
              assert(loaded._tag === "Value" && json(loaded.value) === true)
              const none = { alt: false, control: false, meta: false, shift: false }
              const send = (event: Adapter.InputEvent) => world.adapter.dispatchInput(page, [event])
              yield* send({
                _tag: "Mouse",
                type: "move",
                x: 150,
                y: 80,
                button: "none",
                clickCount: 0,
                modifiers: none,
                buttons: 0
              })
              yield* send({
                _tag: "Mouse",
                type: "down",
                x: 150,
                y: 80,
                button: "left",
                clickCount: 1,
                modifiers: none,
                buttons: 1
              })
              // Wheels follow their point without changing where the held button is released.
              yield* send({ _tag: "Wheel", x: 150, y: 80, deltaX: 0, deltaY: 10, modifiers: none })
              yield* send({
                _tag: "Mouse",
                type: "move",
                x: 20,
                y: 20,
                button: "none",
                clickCount: 0,
                modifiers: none,
                buttons: 1
              })
              yield* send({ _tag: "Wheel", x: 20, y: 20, deltaX: 0, deltaY: 10, modifiers: none })
              yield* send({
                _tag: "Mouse",
                type: "up",
                x: 20,
                y: 20,
                button: "left",
                clickCount: 1,
                modifiers: none,
                buttons: 0
              })
              const got = Effect.flatMap(
                world.adapter.evaluate(realm, {
                  functionDeclaration:
                    "() => got.filter(x => !x.endsWith('wheel')).join(',') + '|' + got.filter(x => x.endsWith('wheel')).sort().join(',')",
                  arguments: [],
                  awaitPromise: false,
                  result: "value",
                  userActivation: false
                }),
                (result) =>
                  result._tag === "Value" && json(result.value) === "loaded,down,up|child wheel,parent wheel"
                    ? Effect.void
                    : Effect.fail(
                      `unexpected release or wheel recipients: ${
                        result._tag === "Value" ? JSON.stringify(json(result.value)) : result.text
                      }`
                    )
              )
              yield* got.pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("100 millis") }))
            }),
          timeout
        )

        it.effect(
          "sends input to a transparent element in a cross-site frame that paints nothing but holds a painted frame",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const fixture = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
              // The wrapper paints nothing of its own: a borderless frame that paints, under a transparent element
              // that takes the click. It says it has loaded, then holds its main thread for a second, so the input
              // request below starts before it is drawn
              const inner = `<body style="margin:0;background:red"></body>`
              const wrapper = `<body style="margin:0"><iframe src="${
                fixture(world.site.origin, inner)
              }" style="position:absolute;left:0;top:0;width:200px;height:100px;border:0"></iframe><div style="position:absolute;left:0;top:0;width:200px;height:100px;z-index:1" onclick="top.postMessage('clicked', '*')"></div><script>top.postMessage('loaded', '*'); const end = performance.now() + 1000; while (performance.now() < end) {}</script></body>`
              yield* goto(
                world,
                page,
                fixture(
                  world.site.origin,
                  `<body style="margin:0"><script>window.got = []; addEventListener('message', (e) => got.push(e.data))</script><iframe id="cross" src="${
                    fixture(world.site.crossSite, wrapper)
                  }" style="position:absolute;left:100px;top:50px;width:200px;height:100px;border:0"></iframe></body>`
                )
              )
              const added = yield* world.facts.when("FrameAdded")
              const realm = yield* mainRealm(world, page)
              const loaded = yield* world.adapter.evaluate(realm, {
                functionDeclaration:
                  "() => window.got.includes('loaded') || new Promise((resolve) => addEventListener('message', (e) => { if (e.data === 'loaded') resolve(true) }))",
                arguments: [],
                awaitPromise: true,
                result: "value",
                userActivation: false
              })
              assert(loaded._tag === "Value" && json(loaded.value) === true)
              const none = { alt: false, control: false, meta: false, shift: false }
              const origin = { x: 100, y: 50 }
              const matrix = Matrix.translation(origin.x, origin.y)
              const x = origin.x + 40
              const y = origin.y + 25
              yield* world.adapter.dispatchInput(page, [
                { _tag: "Mouse", type: "move", x, y, button: "none", clickCount: 0, modifiers: none, buttons: 0 },
                { _tag: "Mouse", type: "down", x, y, button: "left", clickCount: 1, modifiers: none, buttons: 1 },
                { _tag: "Mouse", type: "up", x, y, button: "left", clickCount: 1, modifiers: none, buttons: 0 }
              ], { frame: added.frame, matrix, path: [{ frame: added.frame, matrix }] })
              const clicked = Effect.flatMap(
                world.adapter.evaluate(realm, {
                  functionDeclaration: "() => window.got.includes('clicked')",
                  arguments: [],
                  awaitPromise: false,
                  result: "value",
                  userActivation: false
                }),
                (result) =>
                  result._tag === "Value" && json(result.value) === true
                    ? Effect.void
                    : Effect.fail("wrapper's transparent element clicked message was not received")
              )
              yield* clicked.pipe(Effect.retry({ times: 30, schedule: Schedule.spaced("100 millis") }))
            }),
          timeout
        )

        it.effect("delivers a prompt as an obligation that takes one decision", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/hello`)
            const realm = yield* mainRealm(world, page)
            const answer = yield* world.adapter.evaluate(realm, {
              functionDeclaration: "() => prompt('Name?', 'anon')",
              arguments: [],
              awaitPromise: true,
              result: "value",
              userActivation: false
            }).pipe(Effect.forkChild)
            const opened = yield* world.facts.when("ObligationOpened", (fact) => fact.subject._tag === "Prompt")
            // A backend that can't say a dialog's kind says it's unknown, with no default text
            assert.deepInclude(
              opened.subject,
              (yield* supports(world, "prompts.kind"))
                ? { kind: "prompt", message: "Name?", defaultValue: "anon", page }
                : { kind: "unknown", message: "Name?", defaultValue: "", page }
            )
            yield* world.adapter.resolve(opened.obligation, { _tag: "Accept", promptText: Option.some("Strider") })
            const result = yield* Fiber.join(answer)
            assert(result._tag === "Value")
            assert.deepStrictEqual(result.value, { type: "string", value: "Strider" })
            const closed = yield* world.facts.when("PromptClosed")
            assert.strictEqual(closed.outcome._tag, "Accepted")
            yield* world.facts.when("ObligationEnded", (fact) => fact.obligation === opened.obligation)
          }), timeout)

        it.effect("intercepts requests: fulfill, fail, continue with new headers", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            const { context, page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/hello`)
            yield* world.adapter.declare(
              { _tag: "UserContext", context },
              {
                _tag: "Intercept",
                patterns: [`${world.site.origin}/json*`, `${world.site.origin}/headers*`],
                phases: ["request"]
              }
            )
            const fulfilled = yield* evaluate(world, page, "() => fetch('/json').then((r) => r.text())").pipe(
              Effect.forkChild
            )
            const first = yield* world.facts.when("ObligationOpened", (fact) => fact.subject._tag === "PausedRequest")
            assert(first.subject._tag === "PausedRequest")
            assert.strictEqual(first.subject.request.url, `${world.site.origin}/json`)
            yield* world.adapter.resolve(first.obligation, {
              _tag: "Fulfill",
              status: 200,
              headers: { "content-type": "text/plain" },
              body: new TextEncoder().encode("from the route")
            })
            assert.strictEqual(yield* Fiber.join(fulfilled), "from the route")
            const failed = yield* evaluate(world, page, "() => fetch('/json').then(() => 'ok', () => 'failed')").pipe(
              Effect.forkChild
            )
            const second = yield* world.facts.when(
              "ObligationOpened",
              (fact) => fact.subject._tag === "PausedRequest" && fact.obligation !== first.obligation
            )
            yield* world.adapter.resolve(second.obligation, { _tag: "Fail", error: "failed" })
            assert.strictEqual(yield* Fiber.join(failed), "failed")
            const continued = yield* evaluate(world, page, "() => fetch('/headers').then((r) => r.json())").pipe(
              Effect.forkChild
            )
            const third = yield* world.facts.when(
              "ObligationOpened",
              (fact) => fact.subject._tag === "PausedRequest" && fact.subject.request.url.endsWith("/headers")
            )
            // Headers replace the request's own, on every backend: keep them, and add one
            assert(third.subject._tag === "PausedRequest")
            yield* world.adapter.resolve(third.obligation, {
              _tag: "Continue",
              overrides: Option.some({ headers: { ...third.subject.request.headers, "x-strider": "continued" } })
            })
            const headers = yield* Fiber.join(continued)
            assert.deepInclude(headers as object, { "x-strider": "continued" })
          }), timeout)

        it.effect(
          "gives a paused request's body, a paused response's where it can, and asks about a challenge",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              const { context, page } = yield* world.newPage
              const origin = world.site.origin
              yield* goto(world, page, `${origin}/hello`)
              const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
              const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
              // Every backend has the body as it was sent; a new body sends its own length
              yield* Effect.scoped(Effect.gen(function*() {
                yield* world.adapter.declare(
                  { _tag: "UserContext", context },
                  { _tag: "Intercept", patterns: [`${origin}/echo*`], phases: ["request"] }
                )
                const posted = yield* evaluate(
                  world,
                  page,
                  "() => fetch('/echo', { method: 'POST', body: 'hello' }).then((r) => r.json()).then((j) => j.body)"
                ).pipe(Effect.forkChild)
                const opened = yield* world.facts.when(
                  "ObligationOpened",
                  (fact) => fact.subject._tag === "PausedRequest" && fact.subject.request.url.endsWith("/echo")
                )
                const body = yield* world.adapter.pausedRequestBody(opened.obligation)
                assert.strictEqual(Option.getOrUndefined(Option.map(body, decode)), "hello")
                yield* world.adapter.resolve(opened.obligation, {
                  _tag: "Continue",
                  overrides: Option.some({ body: new TextEncoder().encode("a longer body") })
                })
                assert.strictEqual(yield* Fiber.join(posted), "a longer body")
              }))
              // A response's body at the response phase is CDP's alone
              yield* Effect.scoped(Effect.gen(function*() {
                yield* world.adapter.declare(
                  { _tag: "UserContext", context },
                  { _tag: "Intercept", patterns: [`${origin}/json*`], phases: ["response"] }
                )
                const fetched = yield* evaluate(world, page, "() => fetch('/json').then((r) => r.text())").pipe(
                  Effect.forkChild
                )
                const opened = yield* world.facts.when(
                  "ObligationOpened",
                  (fact) => fact.subject._tag === "PausedRequest" && fact.subject.phase === "response"
                )
                const body = yield* Effect.exit(world.adapter.pausedResponseBody(opened.obligation))
                if (capabilities.has("interception.responseBody")) {
                  assert(Exit.isSuccess(body), String(body))
                  assert.strictEqual(decode(body.value), `{"hello":"world"}`)
                } else {
                  assert(Exit.isFailure(body))
                  assert.deepInclude((Cause.squash(body.cause) as Adapter.AdapterError).reason, {
                    _tag: "Unsupported",
                    capability: "interception.responseBody"
                  })
                }
                yield* world.adapter.resolve(opened.obligation, { _tag: "Continue", overrides: Option.none() })
                assert.strictEqual(yield* Fiber.join(fetched), `{"hello":"world"}`)
              }))
              if (!capabilities.has("interception.auth")) {
                return
              }
              // A challenge is asked about, once the request it came for is intercepted as it starts
              yield* Effect.scoped(Effect.gen(function*() {
                yield* world.adapter.declare(
                  { _tag: "UserContext", context },
                  { _tag: "Intercept", patterns: [`${origin}/auth*`], phases: ["auth"] }
                )
                const navigating = yield* world.adapter.navigate(page, `${origin}/auth`, {
                  referrer: Option.none(),
                  referrerPolicy: Option.none()
                })
                  .pipe(
                    Effect.forkChild
                  )
                const opened = yield* world.facts.when(
                  "ObligationOpened",
                  (fact) => fact.subject._tag === "PausedRequest" && fact.subject.phase === "auth"
                )
                assert(opened.subject._tag === "PausedRequest")
                assert.strictEqual(Option.getOrThrow(opened.subject.challenge).realm, "strider")
                yield* world.adapter.resolve(opened.obligation, {
                  _tag: "ProvideCredentials",
                  username: "strider",
                  password: "secret"
                })
                const navigation = yield* Fiber.join(navigating)
                const ended = yield* world.facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
                assert(ended.outcome._tag === "Committed", `outcome ${ended.outcome._tag}`)
                yield* loaded(world, ended.outcome.document)
                assert.strictEqual(yield* evaluate(world, page, "() => document.body.innerText"), "signed in")
              }))
            }),
          timeout
        )

        it.effect(
          "ends a navigation a route fails, and refuses what the backend can't do",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              const { context, page } = yield* world.newPage
              const origin = world.site.origin
              const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
              // A navigation whose request is failed, or aborted where the backend can, still ends
              yield* Effect.scoped(Effect.gen(function*() {
                yield* world.adapter.declare(
                  { _tag: "UserContext", context },
                  { _tag: "Intercept", patterns: [`${origin}/blocked*`], phases: ["request"] }
                )
                const navigating = yield* world.adapter.navigate(page, `${origin}/blocked`, {
                  referrer: Option.none(),
                  referrerPolicy: Option.none()
                })
                  .pipe(
                    Effect.forkChild
                  )
                const opened = yield* world.facts.when(
                  "ObligationOpened",
                  (fact) => fact.subject._tag === "PausedRequest" && fact.subject.request.url.endsWith("/blocked")
                )
                const reason = capabilities.has("interception.abortReason") ? "aborted" : "failed"
                yield* world.adapter.resolve(opened.obligation, { _tag: "Fail", error: reason })
                const navigation = yield* Fiber.join(navigating)
                const ended = yield* world.facts.when("NavigationEnded", (fact) => fact.navigation === navigation)
                assert.strictEqual(ended.outcome._tag, "Failed")
              }))
              // Each override a backend can't apply is refused under the capability that says so, never ignored
              const overrides: ReadonlyArray<readonly [string, Adapter.Override]> = [
                ["emulation.touch", { _tag: "Touch", enabled: true, maxTouchPoints: 5 }],
                ["emulation.viewport.mobile", {
                  _tag: "Viewport",
                  width: 400,
                  height: 700,
                  deviceScaleFactor: 2,
                  mobile: true
                }],
                ["emulation.geolocation.unavailable", { _tag: "Geolocation", position: Option.none() }],
                ["emulation.network.throttling", {
                  _tag: "NetworkConditions",
                  download: 1e6,
                  upload: 1e6,
                  latency: 10
                }],
                ["emulation.cpuSlowdown", { _tag: "CpuThrottling", rate: 2 }]
              ]
              for (const [capability, override] of overrides) {
                const declared = yield* Effect.exit(Effect.scoped(
                  world.adapter.declare({ _tag: "UserContext", context }, { _tag: "Override", override })
                ))
                const entry = capabilities.entries.find((each) => each.name === capability)
                assert.isDefined(entry, capability)
                if (entry.status === "unsupported") {
                  assert(Exit.isFailure(declared), capability)
                  assert.deepInclude((Cause.squash(declared.cause) as Adapter.AdapterError).reason, {
                    _tag: "Unsupported",
                    capability
                  })
                } else {
                  assert(Exit.isSuccess(declared), `${capability}: ${String(declared)}`)
                }
              }
            }),
          timeout
        )

        it.effect(
          "runs an init script only after what it comes after ran, and reports one that throws",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              const { context, page } = yield* world.newPage
              const script = (source: string, after: ReadonlyArray<Adapter.RegistrationId> = []) =>
                world.adapter.declare(
                  { _tag: "UserContext", context },
                  {
                    _tag: "InitScript",
                    source,
                    world: { _tag: "Main" },
                    phase: "user",
                    workers: false,
                    timing: "beforeAuthorScript",
                    after
                  }
                )
              const helper = yield* script("window.order = ['helper']")
              const broken = yield* script("throw new Error('init threw')")
              yield* script("window.order.push('after helper')", [helper])
              yield* script("window.order.push('after broken')", [broken])
              yield* goto(world, page, `${world.site.origin}/hello`)
              assert.deepStrictEqual(yield* evaluate(world, page, "() => window.order"), ["helper", "after helper"])
              const thrown = yield* world.facts.when(
                "UncaughtException",
                (fact) => fact.exception.message === "init threw"
              )
              assert.strictEqual(thrown.exception.name, "Error")
            }),
          timeout
        )

        it.effect("restores the viewport when released immediately after applying it", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            const { context, page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/hello`)
            const width = yield* evaluate(world, page, "() => innerWidth")
            yield* Effect.scoped(world.adapter.declare(
              { _tag: "UserContext", context },
              {
                _tag: "Override",
                override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
              }
            ))
            assert.strictEqual(yield* evaluate(world, page, "() => innerWidth"), width, "the viewport it had before")
          }), timeout)

        it.effect("applies overrides to pages in scope, and restores them when released", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            const { context, page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/hello`)
            const scope = { _tag: "UserContext", context } as const
            // Each override takes effect, or fails with Unsupported naming what's missing; never silently
            const check = Effect.fnUntraced(function*(
              override: Adapter.Override,
              read: string,
              expected: unknown,
              where: Adapter.DeclarationScope = scope
            ) {
              const declared = yield* world.adapter.declare(where, { _tag: "Override", override }).pipe(
                Effect.as(true),
                Effect.catchIf(
                  (error) => error.reason._tag === "Unsupported",
                  () => Effect.succeed(false)
                )
              )
              if (declared) {
                assert.deepStrictEqual(yield* evaluate(world, page, read), expected, override._tag)
              }
              return declared
            })
            const width = yield* evaluate(world, page, "() => innerWidth")
            yield* Effect.scoped(Effect.gen(function*() {
              const viewport = yield* check(
                { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false },
                "() => innerWidth",
                640
              )
              assert.isTrue(viewport, "every backend sets the viewport")
              yield* check(
                { _tag: "TimeZone", timeZone: "Asia/Tokyo" },
                "() => Intl.DateTimeFormat().resolvedOptions().timeZone",
                "Asia/Tokyo"
              )
              yield* check(
                { _tag: "Locale", locale: "de-DE" },
                "() => new Intl.NumberFormat().resolvedOptions().locale",
                "de-DE"
              )
              yield* check(
                { _tag: "Media", media: Option.none(), features: { "prefers-color-scheme": "dark" } },
                "() => matchMedia('(prefers-color-scheme: dark)').matches",
                true
              )
              yield* check(
                { _tag: "ExtraHeaders", headers: { "x-extra": "1" } },
                "() => fetch('/headers').then((r) => r.json()).then((headers) => headers['x-extra'])",
                "1"
              )
              const offline = yield* check(
                { _tag: "Offline", offline: true },
                "() => fetch('/json').then(() => [navigator.onLine, 'ok'], () => [navigator.onLine, 'failed'])",
                [false, "failed"],
                { _tag: "Page", page }
              )
              if (offline) {
                yield* Effect.void
              }
            }))
            assert.strictEqual(yield* evaluate(world, page, "() => innerWidth"), width, "the viewport it had before")
            assert.isTrue(yield* evaluate(world, page, "() => navigator.onLine"))
          }), timeout)

        it.effect("reports console messages and uncaught exceptions", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            const before = Date.now()
            yield* goto(world, page, `${world.site.origin}/console`)
            const hello = yield* world.facts.when("ConsoleMessage", (fact) => fact.message.text === "hello 42")
            // The browser's wall-clock time when it logged the message, which runs on this machine's clock
            assert.isAtLeast(DateTime.toEpochMillis(hello.message.timestamp), before)
            assert.isAtMost(DateTime.toEpochMillis(hello.message.timestamp), Date.now())
            assert.strictEqual(hello.message.level, "log")
            assert.deepStrictEqual(hello.message.origin, { _tag: "Page", page })
            // 1-based, as stack traces print it: the page is one line
            assert.strictEqual(Option.getOrThrow(hello.message.location).line, 1)
            const bad = yield* world.facts.when("ConsoleMessage", (fact) => fact.message.text === "bad")
            assert.strictEqual(bad.message.level, "error")
            const thrown = yield* world.facts.when("UncaughtException")
            assert.strictEqual(thrown.exception.name, "TypeError")
            assert.strictEqual(thrown.exception.message, "thrown here")
            // A thrown value that isn't an Error reads as an Error whose message is the value
            yield* evaluate(world, page, "() => { setTimeout(() => { throw 'a string' }) }")
            const raw = yield* world.facts.when("UncaughtException", (fact) => fact.exception.message === "a string")
            assert.strictEqual(raw.exception.name, "Error")
            // A message logged again is its own message, at its own time, though stock WebKit reports it as a repeat
            // of the first
            yield* evaluate(
              world,
              page,
              `() => { for (let i = 0; i < 2; i++) { console.log("again"); const end = Date.now() + 5; while (Date.now() < end); } }`
            )
            const first = yield* world.facts.when("ConsoleMessage", (fact) => fact.message.text === "again")
            const second = yield* world.facts.when(
              "ConsoleMessage",
              (fact) => fact.message.text === "again" && fact !== first
            )
            assert.isAbove(
              DateTime.toEpochMillis(second.message.timestamp),
              DateTime.toEpochMillis(first.message.timestamp)
            )
          }), timeout)

        it.effect("renders a console message's objects as previews of their values", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/console-previews`)
            const texts = (yield* world.facts.when("ConsoleMessage", (fact) => fact.message.text.startsWith("worker")))
              .message.text
            const all = world.facts.all("ConsoleMessage").map((fact) => fact.message.text)
            assert.deepStrictEqual(all.slice(0, 2), [
              "[1, 2, 3] {a: 1} Window",
              "{toString: Function, valueOf: Function}"
            ])
            // BiDi serializes an array's holes as `undefined`, so Firefox can't tell one from the other
            assert.strictEqual(
              all[2],
              world.adapter.info.protocol === "bidi"
                ? "[undefined, 1, undefined, undefined, 2]"
                : "[empty, 1, empty x 2, 2]"
            )
            assert.strictEqual(all[3], "[Array(2), Object] Map(1) {'k' => 1} Set(1) {1} null undefined -0 1n str")
            assert.strictEqual(all[4], "div#d #document")
            // An Error reads as its name and its whole message, without its stack
            assert.strictEqual(all[5], "an error Error: boom\nsecond line")
            // A format takes the arguments it names, and the rest follow it. Firefox applies the format itself and
            // sends the text around an object `%o` took as arguments of their own, which join with a space
            assert.deepStrictEqual(all.slice(6, 8), [
              world.adapter.info.protocol === "bidi" ? "{a: 1}  and 5 [2]" : "{a: 1} and 5 [2]",
              "styled {a: 1}"
            ])
            assert.strictEqual(texts, "worker {a: 1}")
          }), timeout)

        it.effect(
          "keeps console Error message lines and removes frames with parenthesized source URLs",
          () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              yield* gotoLoaded(world, page, `${world.site.origin}/hello`)
              yield* evaluate(
                world,
                page,
                `() => {
                console.log(new Error("boom\\n    at message text"))
                console.log(new Error("boom\\n    at see native"))
                console.log([new Error("boom\\n…")])
                console.log(new Function('return new Error("boom")\\n//# sourceURL=https://example.test/a(b).js')())
              }`
              )
              yield* world.facts.when("ConsoleMessage", () => world.facts.all("ConsoleMessage").length >= 4)
              assert.deepStrictEqual(
                world.facts.all("ConsoleMessage").map((fact) => fact.message.text),
                [
                  "Error: boom\n    at message text",
                  "Error: boom\n    at see native",
                  world.adapter.info.protocol === "bidi" ? "[Error]" : "[Error: boom\n…]",
                  "Error: boom"
                ]
              )
            }),
          timeout
        )

        it.effect("captures overridden viewports and full pages beyond the native view", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/hello`)
            yield* evaluate(
              world,
              page,
              `() => {
              document.documentElement.style.overflow = 'hidden';
              document.body.style.cssText = 'margin:0;width:1400px;height:1200px;background:rgb(0,255,0)';
              document.body.innerHTML = '<div style="position:absolute;left:950px;top:650px;width:50px;height:50px;background:rgb(255,0,0)"></div><div style="position:absolute;left:1350px;top:1150px;width:50px;height:50px;background:rgb(0,0,255)"></div>';
            }`
            )
            for (const [width, height] of [[640, 480], [1000, 700]] as const) {
              yield* Effect.scoped(Effect.gen(function*() {
                yield* world.adapter.declare(
                  { _tag: "Page", page },
                  {
                    _tag: "Override",
                    override: { _tag: "Viewport", width, height, deviceScaleFactor: 1, mobile: false }
                  }
                )
                for (const fullPage of [false, true]) {
                  const png = yield* world.adapter.screenshot(page, {
                    format: "png",
                    quality: Option.none(),
                    clip: Option.none(),
                    fullPage,
                    scale: "device",
                    omitBackground: false,
                    clipScale: 1
                  })
                  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
                  assert.deepStrictEqual(
                    [view.getUint32(16), view.getUint32(20)],
                    fullPage ? [1400, 1200] : [width, height]
                  )
                  const x = fullPage ? 1375 : width - 25
                  const y = fullPage ? 1175 : height - 25
                  const pixel = yield* evaluate(
                    world,
                    page,
                    `async () => {
                    const image = new Image();
                    image.src = 'data:image/png;base64,${Buffer.from(png).toString("base64")}';
                    await image.decode();
                    const canvas = document.createElement('canvas');
                    canvas.width = image.width; canvas.height = image.height;
                    const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
                    return Array.from(context.getImageData(${x}, ${y}, 1, 1).data);
                  }`
                  )
                  assert.deepStrictEqual(
                    pixel,
                    fullPage ?
                      [0, 0, 255, 255] :
                      width === 1000
                      ? [255, 0, 0, 255]
                      : [0, 255, 0, 255]
                  )
                }
              }))
            }
          }), timeout)

        it.effect("captures screencast frames at the overridden viewport's size", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            if (!(yield* supports(world, "capability.screencast"))) {
              return
            }
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/hello`)
            yield* evaluate(
              world,
              page,
              `() => { document.documentElement.style.overflow = 'hidden'; let n = 0; setInterval(() => { document.body.style.background = 'rgb(' + (n++ % 255) + ',1,1)' }, 16) }`
            )
            const seen: Record<string, Array<ReadonlyArray<number>>> = {}
            for (const [width, height] of [[640, 480], [1000, 700]] as const) {
              const key = `${width}x${height}`
              seen[key] = []
              yield* Effect.scoped(Effect.gen(function*() {
                yield* world.adapter.declare(
                  { _tag: "Page", page },
                  {
                    _tag: "Override",
                    override: { _tag: "Viewport", width, height, deviceScaleFactor: 1, mobile: false }
                  }
                )
                const frames = yield* world.adapter.screencast(page)
                yield* frames.pipe(
                  Stream.take(6),
                  Stream.runForEach((frame) => Effect.sync(() => seen[key]!.push([frame.width, frame.height]))),
                  Effect.timeout("3 seconds"),
                  Effect.ignore
                )
              }))
              assert.deepStrictEqual(seen[key]!.at(-1), [width, height], "the last frame is the viewport's size")
            }
          }), timeout)

        for (const scrolled of [false, true]) {
          it.effect(
            `keeps wrapped text layout in viewport clips (${scrolled ? "scrolled" : "initial"})`,
            () =>
              Effect.gen(function*() {
                const world = yield* shared(backend)
                const { page } = yield* world.newPage
                yield* gotoLoaded(world, page, `${world.site.origin}/hello`)
                const clip = (yield* evaluate(
                  world,
                  page,
                  `() => {
                document.documentElement.style.cssText = 'overflow-y:scroll';
                document.body.style.cssText = 'margin:0;padding:40px 50px;height:3000px;box-sizing:border-box;background:white';
                document.body.innerHTML = '<div id="wrapped" style="font:20px/24px monospace;height:120px;overflow:hidden;margin-top:${
                  scrolled ? 700 : 0
                }px">' + 'Wrapped text keeps the same line breaks beside a visible scrollbar. '.repeat(40) + '</div>';
                window.scrollTo(0, ${scrolled ? 700 : 0});
                const r = document.querySelector('#wrapped').getBoundingClientRect();
                return { x:r.x+scrollX, y:r.y+scrollY, width:r.width, height:r.height, scrollX, scrollY };
              }`
                )) as { x: number; y: number; width: number; height: number; scrollX: number; scrollY: number }
                const { scrollX, scrollY, ...region } = clip
                const options = {
                  format: "png" as const,
                  quality: Option.none(),
                  fullPage: false,
                  scale: "device" as const,
                  omitBackground: false,
                  clipScale: 1
                }
                const viewport = yield* world.adapter.screenshot(page, { ...options, clip: Option.none() })
                const clipped = yield* world.adapter.screenshot(page, { ...options, clip: Option.some(region) })
                const difference = yield* evaluate(
                  world,
                  page,
                  `async () => {
                const load = async (data) => { const image = new Image(); image.src = 'data:image/png;base64,' + data; await image.decode(); return image; };
                const viewport = await load('${Buffer.from(viewport).toString("base64")}');
                const clipped = await load('${Buffer.from(clipped).toString("base64")}');
                const canvas = document.createElement('canvas'); canvas.width = ${clip.width}; canvas.height = ${clip.height};
                const ctx = canvas.getContext('2d'); ctx.drawImage(viewport, -${clip.x - scrollX}, -${
                  clip.y - scrollY
                });
                const expected = ctx.getImageData(0,0,canvas.width,canvas.height).data;
                ctx.clearRect(0,0,canvas.width,canvas.height); ctx.drawImage(clipped,0,0);
                const actual = ctx.getImageData(0,0,canvas.width,canvas.height).data;
                let different = 0; for(let i=0;i<actual.length;i++) if(actual[i]!==expected[i]) different++;
                return { different, width:clipped.width, height:clipped.height };
              }`
                )
                assert.deepStrictEqual(difference, { different: 0, width: clip.width, height: clip.height })
              }),
            timeout
          )
        }

        it.effect("captures distinct partly and wholly offscreen markers", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/hello`)
            const height = (yield* evaluate(
              world,
              page,
              `() => {
              document.body.style.cssText = 'margin:0;height:3000px;background:rgb(0,128,0)';
              return innerHeight;
            }`
            )) as number
            for (const y of [height - 60, height + 40]) {
              yield* evaluate(
                world,
                page,
                `() => {
                document.body.innerHTML = '<div style="position:absolute;left:50px;top:${y}px;width:100px;height:60px;background:red"></div><div style="position:absolute;left:50px;top:${
                  y + 60
                }px;width:100px;height:60px;background:blue"></div>';
              }`
              )
              const png = yield* world.adapter.screenshot(page, {
                format: "png",
                quality: Option.none(),
                fullPage: false,
                scale: "device",
                omitBackground: false,
                clipScale: 1,
                clip: Option.some({ x: 50, y, width: 100, height: 120 })
              })
              const pixels = yield* evaluate(
                world,
                page,
                `async () => {
                const image = new Image(); image.src = 'data:image/png;base64,${
                  Buffer.from(png).toString("base64")
                }'; await image.decode();
                const canvas = document.createElement('canvas'); canvas.width=100; canvas.height=120;
                const ctx=canvas.getContext('2d'); ctx.drawImage(image,0,0);
                return [image.width,image.height, ...ctx.getImageData(50,30,1,1).data, ...ctx.getImageData(50,90,1,1).data];
              }`
              )
              assert.deepStrictEqual(pixels, [100, 120, 255, 0, 0, 255, 0, 0, 255, 255])
            }
          }), timeout)

        it.effect("captures screenshots and PDFs, and reads response bodies", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* world.adapter.declare(
              { _tag: "Page", page },
              { _tag: "BodyCollection", bodies: ["response"], maxBytes: 1024 * 1024 }
            )
            const { outcome } = yield* goto(world, page, `${world.site.origin}/json`)
            assert(outcome._tag === "Committed")
            const body = yield* world.adapter.responseBody(Option.getOrThrow(outcome.response))
            assert.strictEqual(new TextDecoder().decode(body), `{"hello":"world"}`)
            const png = yield* world.adapter.screenshot(page, {
              format: "png",
              quality: Option.none(),
              clip: Option.none(),
              fullPage: false,
              scale: "device",
              omitBackground: false,
              clipScale: 1
            })
            assert.deepStrictEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47])
            const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
            if (!capabilities.has("pdf")) {
              return
            }
            const pdf = yield* world.adapter.pdf(page, {
              landscape: false,
              printBackground: false,
              scale: 1,
              paperWidth: 8.5,
              paperHeight: 11,
              margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
              pageRanges: Option.none(),
              header: Option.none(),
              footer: Option.none(),
              preferCssPageSize: false,
              tagged: false,
              outline: false,
              waitForFonts: true
            })
            const text = new TextDecoder("latin1").decode(pdf)
            assert.strictEqual(text.slice(0, 5), "%PDF-")
            // Untagged, as asked: Firefox tags its PDFs unless its launch turns tagging off
            assert.isFalse(text.includes("/StructTreeRoot"), "the PDF has a structure tree")
            assert.isFalse(text.includes("/MarkInfo"), "the PDF is marked as tagged")
          }), timeout)

        it.effect("reads, sets and clears cookies, and grants permissions, per context", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            const { context, page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/cookie`)
            const cookies = yield* world.adapter.cookies(context)
            const flavor = cookies.find((cookie) => cookie.name === "flavor")
            assert.isDefined(flavor)
            assert.strictEqual(Redacted.value(flavor.value), "oat")
            yield* world.adapter.setCookies(context, [{
              ...flavor,
              name: "set",
              value: Redacted.make("by-strider")
            }])
            assert.include(yield* evaluate(world, page, "() => document.cookie"), "set=by-strider")
            const other = yield* world.newContext
            assert.isEmpty(yield* world.adapter.cookies(other))
            yield* world.adapter.clearCookies(context)
            assert.isEmpty(yield* world.adapter.cookies(context))
            const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
            const granted = world.adapter.grantPermissions(
              context,
              Option.some(world.site.origin),
              ["geolocation"],
              "granted"
            )
            if (!capabilities.has("permissions")) {
              const error = yield* Effect.flip(granted)
              assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "permissions" })
              return
            }
            yield* granted
            assert.strictEqual(
              yield* evaluate(
                world,
                page,
                "() => navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state)"
              ),
              "granted"
            )
          }), timeout)

        it.effect("delivers a file chooser as an obligation, and sets its files", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            const declared = world.adapter.declare({ _tag: "Page", page }, { _tag: "FileChooser" })
            if (!(yield* supports(world, "fileChooser"))) {
              const error = yield* Effect.flip(declared)
              assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "fileChooser" })
              return
            }
            yield* declared
            yield* gotoLoaded(world, page, `${world.site.origin}/form`)
            yield* evaluate(world, page, "() => document.querySelector('#f').click()", true)
            const opened = yield* world.facts.when("ObligationOpened", (fact) => fact.subject._tag === "FileChooser")
            assert(opened.subject._tag === "FileChooser")
            assert.isTrue(opened.subject.multiple)
            yield* world.adapter.resolve(opened.obligation, { _tag: "SetFiles", files: [import.meta.filename] })
            assert.strictEqual(
              yield* evaluate(world, page, "() => document.querySelector('#f').files[0].name"),
              "conformance.ts"
            )
            // A path with no file: Firefox refuses it, naming it; Chromium and stock WebKit put it on the input
            // The existing path is a prefix of the missing one; the refusal must name the missing file.
            const missing = `${import.meta.filename}.missing.txt`
            yield* evaluate(world, page, "() => document.querySelector('#f').click()", true)
            const again = yield* world.facts.when(
              "ObligationOpened",
              (fact) => fact.subject._tag === "FileChooser" && fact.obligation !== opened.obligation
            )
            const set = yield* Effect.exit(
              world.adapter.resolve(again.obligation, { _tag: "SetFiles", files: [import.meta.filename, missing] })
            )
            if (Exit.isFailure(set)) {
              const error = Cause.squash(set.cause) as { readonly reason?: unknown }
              assert.deepInclude(error.reason, { _tag: "FileUnreadable", path: missing })
              yield* world.adapter.resolve(again.obligation, { _tag: "Cancel" })
              const ended = yield* world.facts.when("ObligationEnded", (fact) => fact.obligation === again.obligation)
              assert.strictEqual(ended.reason, "resolved")
            } else {
              // Stock WebKit appends to a multiple input's files rather than replacing them
              assert.strictEqual(
                yield* evaluate(world, page, "() => [...document.querySelector('#f').files].at(-1).name"),
                "conformance.ts.missing.txt"
              )
            }
          }), timeout)

        it.effect("allows downloads to a directory and reports them", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            const { context, page } = yield* world.newPage
            const directory = (yield* Effect.promise(() => import("node:os"))).tmpdir() +
              `/strider-downloads-${process.pid}`
            const declared = world.adapter.declare(
              { _tag: "UserContext", context },
              { _tag: "Downloads", behavior: { _tag: "Allow", directory } }
            )
            if (!(yield* supports(world, "downloads"))) {
              const error = yield* Effect.flip(declared)
              assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "downloads" })
              return
            }
            yield* declared
            yield* goto(world, page, `${world.site.origin}/hello`)
            const { outcome } = yield* goto(world, page, `${world.site.origin}/download`)
            assert.strictEqual(outcome._tag, "Download")
            const started = yield* world.facts.when("DownloadStarted")
            assert.strictEqual(started.suggestedFilename, "hello.txt")
            const ended = yield* world.facts.when("DownloadEnded", (fact) => fact.download === started.download)
            assert(ended.outcome._tag === "Completed")
            const path = Option.getOrThrow(ended.outcome.path)
            const fs = yield* Effect.promise(() => import("node:fs/promises"))
            assert.strictEqual(yield* Effect.promise(() => fs.readFile(path, "utf8")), "hello, download")
          }), timeout)

        it.effect("reports workers as realms, with their console", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { context, page } = yield* world.newPage
            const before = Date.now()
            yield* goto(world, page, `${world.site.origin}/worker`)
            const realm = yield* world.facts.when("RealmAdded", (fact) => fact.kind._tag === "Worker")
            assert(realm.kind._tag === "Worker")
            assert.strictEqual(realm.kind.worker._tag, "Dedicated")
            // A dedicated worker belongs to its page, and so to its context
            assert.deepStrictEqual([realm.kind.page, realm.kind.context], [Option.some(page), Option.some(context)])
            const message = yield* world.facts.when("ConsoleMessage", (fact) => fact.message.text === "from the worker")
            assert.isAtLeast(DateTime.toEpochMillis(message.message.timestamp), before)
            assert.isAtMost(DateTime.toEpochMillis(message.message.timestamp), Date.now())
            // Firefox 158 attributes a dedicated worker's console to its owner, the window realm (recorded 2026-10-20)
            const owner = realm.kind.worker._tag === "Dedicated"
              ? Option.getOrUndefined(realm.kind.worker.owner)
              : undefined
            assert.include([realm.realm, owner], Option.getOrUndefined(message.realm))
          }), timeout)

        it.effect("reports a WebSocket's frames", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
            if (!capabilities.has("webSocketFrames")) {
              const entry = capabilities.entries.find((entry) => entry.name === "webSocketFrames")
              assert.strictEqual(entry?.status, "unsupported", "a missing capability is said to be unsupported")
              return
            }
            const { page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/socket`)
            const opened = yield* world.facts.when("ConnectionOpened")
            assert.strictEqual(opened.kind, "webSocket")
            const sent = yield* world.facts.when("ConnectionFrame", (fact) => fact.frame.direction === "sent")
            assert.deepStrictEqual(sent.frame.payload, { _tag: "Text", text: "ping" })
            yield* world.facts.when("ConnectionFrame", (fact) => fact.frame.direction === "received")
            yield* world.facts.when("ConnectionClosed", (fact) => fact.connection === opened.connection)
            // The close handshake's control frames aren't messages
            const frames = world.facts.all("ConnectionFrame").filter((fact) => fact.connection === opened.connection)
            assert.deepStrictEqual(frames.map((fact) => fact.frame.payload._tag), ["Text", "Text"])
          }), timeout)

        it.effect(
          "cancels a download in progress, where the protocol can",
          () => Effect.flatMap(own(backend), cancelsDownload),
          timeout
        )

        it.effect("closes pages and removes contexts, with the reason", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            const { context, page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/hello`)
            yield* world.adapter.closePage(page, { runBeforeUnload: false })
            const removed = yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === page)
            assert.deepStrictEqual(removed.reason, new Target.PageClosed({ by: "command" }))
            const second = yield* world.adapter.createPage(context)
            yield* world.adapter.removeUserContext(context)
            const gone = yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === second)
            assert.deepStrictEqual(gone.reason, new Target.PageClosed({ by: "userContextRemoved" }))
            yield* world.facts.when("UserContextRemoved", (fact) => fact.context === context)
          }), timeout)

        it.effect("asks before closing a page with a beforeunload handler, when told to", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            const { page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/beforeunload`)
            if (!(yield* supports(world, "close.runBeforeUnload"))) {
              const error = yield* Effect.flip(world.adapter.closePage(page, { runBeforeUnload: true }))
              assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "close.runBeforeUnload" })
              return
            }
            yield* activate(world, page)
            yield* world.adapter.closePage(page, { runBeforeUnload: true })
            const opened = yield* world.facts.when("ObligationOpened", (fact) => fact.subject._tag === "Prompt")
            assert.deepInclude(opened.subject, { kind: "beforeunload" })
            yield* world.adapter.resolve(opened.obligation, { _tag: "Dismiss" })
            yield* world.facts.when("PromptClosed")
            // Dismissed, so the page stays
            assert.strictEqual(yield* evaluate(world, page, "() => document.title"), "beforeunload")
          }), timeout)

        it.effect(
          "reports a close whose beforeunload prompt was accepted as the command's",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              if (!(yield* supports(world, "close.runBeforeUnload"))) {
                return
              }
              const { page } = yield* world.newPage
              yield* gotoLoaded(world, page, `${world.site.origin}/beforeunload`)
              yield* activate(world, page)
              yield* world.adapter.closePage(page, { runBeforeUnload: true })
              const opened = yield* world.facts.when("ObligationOpened", (fact) => fact.subject._tag === "Prompt")
              assert.deepInclude(opened.subject, { kind: "beforeunload" })
              yield* world.adapter.resolve(opened.obligation, { _tag: "Accept", promptText: Option.none() })
              const removed = yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === page)
              assert.deepStrictEqual(removed.reason, new Target.PageClosed({ by: "command" }))
            }),
          timeout
        )

        it.effect("reports context removal during a beforeunload close as the context's", () =>
          Effect.gen(function*() {
            const world = yield* own(backend)
            if (!(yield* supports(world, "close.runBeforeUnload"))) {
              return
            }
            const { context, page } = yield* world.newPage
            yield* gotoLoaded(world, page, `${world.site.origin}/beforeunload`)
            yield* activate(world, page)
            yield* world.adapter.closePage(page, { runBeforeUnload: true })
            const opened = yield* world.facts.when("ObligationOpened", (fact) => fact.subject._tag === "Prompt")
            assert.deepInclude(opened.subject, { kind: "beforeunload" })
            yield* world.adapter.removeUserContext(context)
            const removed = yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === page)
            assert.deepStrictEqual(removed.reason, new Target.PageClosed({ by: "userContextRemoved" }))
          }), timeout)

        it.effect(
          "reports a close that ran beforeunload on a page without a listener as the command's",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              if (!(yield* supports(world, "close.runBeforeUnload"))) {
                return
              }
              const { page } = yield* world.newPage
              yield* goto(world, page, `${world.site.origin}/hello`)
              yield* world.adapter.closePage(page, { runBeforeUnload: true })
              const removed = yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === page)
              assert.deepStrictEqual(removed.reason, new Target.PageClosed({ by: "command" }))
            }),
          timeout
        )

        it.effect(
          "reports the page's own close, after a dismissed beforeunload prompt, as the script's",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              if (!(yield* supports(world, "close.runBeforeUnload"))) {
                return
              }
              // A script may close only a page a script opened, so the page is a popup
              const { page: opener } = yield* world.newPage
              yield* goto(world, opener, `${world.site.origin}/hello`)
              yield* evaluate(world, opener, `() => { window.open("/beforeunload") }`, true)
              const { page } = yield* world.facts.when("PageAdded", (fact) => fact.origin._tag === "Opened")
              const committed = yield* world.facts.when(
                "DocumentCommitted",
                (fact) => fact.navigable === page && fact.url.endsWith("/beforeunload")
              )
              yield* world.facts.when("PageReady", (fact) => fact.page === page)
              yield* loaded(world, committed.document)
              yield* activate(world, page)
              yield* world.adapter.closePage(page, { runBeforeUnload: true })
              const opened = yield* world.facts.when("ObligationOpened", (fact) => fact.subject._tag === "Prompt")
              yield* world.adapter.resolve(opened.obligation, { _tag: "Dismiss" })
              yield* world.facts.when("PromptClosed")
              assert.strictEqual(yield* evaluate(world, page, "() => document.title"), "beforeunload")
              // The page closes itself, with its listener gone so nothing asks again
              yield* evaluate(
                world,
                page,
                `() => { removeEventListener("beforeunload", window.stay); setTimeout(() => window.close(), 0) }`
              )
              const removed = yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === page)
              assert.deepStrictEqual(removed.reason, new Target.PageClosed({ by: "script" }))
            }),
          timeout
        )

        it.effect("ends held navigables when the browser dies", () =>
          Effect.gen(function*() {
            const world = yield* launched(backend)
            const { page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/frames`)
            const frame = yield* world.facts.when("FrameAdded", (fact) => fact.parent === page)
            yield* world.kill
            const lost = yield* world.adapter.closed
            assert.strictEqual(lost.initiator, "remote")
            for (const navigable of [page, frame.frame]) {
              const removed = yield* world.facts.when("NavigableRemoved", (fact) => fact.navigable === navigable)
              assert.deepStrictEqual(
                removed.reason,
                backend.observesProcessExit ? new Target.BrowserCrashed({}) : new Target.ConnectionLost({})
              )
            }
            const late = yield* world.adapter.createPage(world.adapter.defaultContext).pipe(Effect.flip)
            assert.strictEqual(late._tag, "AdapterError")
          }), timeout)
      }
    )
    prepare()
  })

export type { Backend }

/** Restoration across different scopes and release order. */
export const viewportRestoration = (backend: Backend, options: { readonly nested?: boolean } = {}) =>
  describe(`${backend.name} viewport restoration`, () => {
    const { fixture, prepare } = sharedConnection(backend, [
      "preserves viewport precedence across broader replacements and creation"
    ])
    layer(fixture, { excludeTestServices: true })(
      (it) => {
        ;(options.nested === false ? it.effect.skip : it.effect)(
          "restores nested viewport overrides",
          () =>
            Effect.gen(function*() {
              const world = yield* own(backend)
              const { context, page } = yield* world.newPage
              yield* goto(world, page, `${world.site.origin}/hello`)
              const original = yield* evaluate(world, page, "() => [innerWidth, innerHeight]")
              yield* Effect.scoped(Effect.gen(function*() {
                yield* world.adapter.declare(
                  { _tag: "UserContext", context },
                  {
                    _tag: "Override",
                    override: { _tag: "Viewport", width: 1000, height: 700, deviceScaleFactor: 1, mobile: false }
                  }
                )
                yield* Effect.scoped(
                  world.adapter.declare(
                    { _tag: "Page", page },
                    {
                      _tag: "Override",
                      override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
                    }
                  )
                )
                assert.deepStrictEqual(yield* evaluate(world, page, "() => [innerWidth, innerHeight]"), [1000, 700])
              }))
              assert.deepStrictEqual(yield* evaluate(world, page, "() => [innerWidth, innerHeight]"), original)
            }),
          timeout
        )

        it.effect("restores replaced viewport overrides released out of order", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/hello`)
            const original = yield* evaluate(world, page, "() => [innerWidth, innerHeight]")
            const first = yield* Scope.make()
            const second = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
            yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
            const declare = (width: number, height: number) =>
              world.adapter.declare(
                { _tag: "Page", page },
                { _tag: "Override", override: { _tag: "Viewport", width, height, deviceScaleFactor: 1, mobile: false } }
              )
            yield* declare(640, 480).pipe(Effect.provideService(Scope.Scope, first))
            yield* declare(1000, 700).pipe(Effect.provideService(Scope.Scope, second))
            yield* Scope.close(first, Exit.void)
            assert.deepStrictEqual(yield* evaluate(world, page, "() => [innerWidth, innerHeight]"), [1000, 700])
            yield* Scope.close(second, Exit.void)
            assert.deepStrictEqual(yield* evaluate(world, page, "() => [innerWidth, innerHeight]"), original)
          }), timeout)

        it.effect(
          "preserves viewport precedence across broader replacements and creation",
          () =>
            Effect.gen(function*() {
              const world = yield* launched(backend)
              const { context, page } = yield* world.newPage
              yield* goto(world, page, `${world.site.origin}/hello`)
              const measure = (target: Target.NavigableId) =>
                evaluate(world, target, "() => [innerWidth, innerHeight, devicePixelRatio]")
              const capabilities = yield* SubscriptionRef.get(world.adapter.capabilities)
              const viewport = capabilities.entries.find((entry) => entry.name === "emulation.viewport")
              assert.isDefined(viewport)
              const contextScale = viewport.status === "supported" ? 2 : 1
              const pageScale = viewport.status === "supported" ? 3 : 1
              if (viewport.status !== "supported") {
                const refused = yield* Effect.scoped(
                  world.adapter.declare(
                    { _tag: "Page", page },
                    {
                      _tag: "Override",
                      override: { _tag: "Viewport", width: 640, height: 600, deviceScaleFactor: 2, mobile: false }
                    }
                  )
                ).pipe(Effect.flip)
                assert.strictEqual(refused.reason._tag, "Unsupported")
              }
              const original = yield* measure(page)
              const browser = yield* Scope.make()
              const userContext = yield* Scope.make()
              const pageScope = yield* Scope.make()
              for (const scope of [browser, userContext, pageScope]) {
                yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
              }
              const declare = (scope: Adapter.DeclarationScope, width: number, ratio: number, lifetime: Scope.Scope) =>
                world.adapter.declare(scope, {
                  _tag: "Override",
                  override: { _tag: "Viewport", width, height: 600, deviceScaleFactor: ratio, mobile: false }
                }).pipe(Effect.provideService(Scope.Scope, lifetime))
              yield* declare({ _tag: "Browser" }, 1100, 1, browser)
              yield* declare({ _tag: "UserContext", context }, 1000, contextScale, userContext)
              yield* declare({ _tag: "Page", page }, 640, pageScale, pageScope)
              yield* Effect.scoped(Effect.gen(function*() {
                yield* world.adapter.declare(
                  { _tag: "UserContext", context },
                  {
                    _tag: "Override",
                    override: { _tag: "Viewport", width: 900, height: 600, deviceScaleFactor: 1, mobile: false }
                  }
                )
                assert.deepStrictEqual(yield* measure(page), [640, 600, pageScale])
                const sibling = yield* world.adapter.createPage(context)
                yield* goto(world, sibling, `${world.site.origin}/hello`)
                assert.deepStrictEqual(yield* measure(sibling), [900, 600, 1])
              }))
              const sibling = yield* world.adapter.createPage(context)
              yield* goto(world, sibling, `${world.site.origin}/hello`)
              assert.deepStrictEqual(yield* measure(sibling), [1000, 600, contextScale])
              const other = yield* world.newPage
              yield* goto(world, other.page, `${world.site.origin}/hello`)
              assert.deepStrictEqual(yield* measure(other.page), [1100, 600, 1])
              assert.deepStrictEqual(yield* measure(page), [640, 600, pageScale])
              assert.deepStrictEqual(yield* measure(sibling), [1000, 600, contextScale])
              yield* Scope.close(browser, Exit.void)
              assert.deepStrictEqual(yield* measure(page), [640, 600, pageScale])
              assert.deepStrictEqual(yield* measure(sibling), [1000, 600, contextScale])
              yield* Scope.close(pageScope, Exit.void)
              assert.deepStrictEqual(yield* measure(page), [1000, 600, contextScale])
              yield* Scope.close(userContext, Exit.void)
              assert.deepStrictEqual(yield* measure(page), original)
              assert.deepStrictEqual(yield* measure(sibling), original)
            }),
          timeout
        )
      }
    )
    prepare()
  })

/** CDP measurement is isolated from author globals and also works during target setup. */
export const viewportMeasurement = (backend: Backend) =>
  describe(`${backend.name} viewport measurement`, () => {
    const { fixture, prepare } = sharedConnection(backend)
    layer(fixture, { excludeTestServices: true })(
      (it) => {
        for (const enabled of [true, false]) {
          it.effect(
            `restores a page created under a context viewport with JavaScript ${enabled ? "on" : "off"}`,
            () =>
              Effect.gen(function*() {
                const world = yield* own(backend)
                const { context, page: control } = yield* world.newPage
                yield* goto(world, control, `${world.site.origin}/hello`)
                const original = yield* evaluate(world, control, "() => [innerWidth, innerHeight]")
                yield* world.adapter.declare(
                  { _tag: "UserContext", context },
                  { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled } }
                )
                const page = yield* Effect.scoped(Effect.gen(function*() {
                  yield* world.adapter.declare(
                    { _tag: "UserContext", context },
                    {
                      _tag: "Override",
                      override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
                    }
                  )
                  const page = yield* world.adapter.createPage(context)
                  yield* goto(world, page, `${world.site.origin}/hello`)
                  assert.deepStrictEqual(yield* evaluate(world, page, "() => [innerWidth, innerHeight]"), [640, 480])
                  return page
                }))
                assert.deepStrictEqual(yield* evaluate(world, page, "() => [innerWidth, innerHeight]"), original)
              }),
            timeout
          )
        }
        for (const shadow of ["\"wide\"", "123"]) {
          it.effect(`restores despite author dimension shadows ${shadow}`, () =>
            Effect.gen(function*() {
              const world = yield* shared(backend)
              const { page } = yield* world.newPage
              const html = `<script>let innerWidth = ${shadow}; let innerHeight = 456;</script>`
              yield* gotoLoaded(world, page, `${world.site.origin}/fixture?html=${encodeURIComponent(html)}`)
              const original = yield* evaluate(world, page, "() => [window.innerWidth, window.innerHeight]")
              yield* Effect.scoped(
                world.adapter.declare(
                  { _tag: "Page", page },
                  {
                    _tag: "Override",
                    override: { _tag: "Viewport", width: 640, height: 480, deviceScaleFactor: 1, mobile: false }
                  }
                )
              )
              assert.deepStrictEqual(
                yield* evaluate(world, page, "() => [window.innerWidth, window.innerHeight]"),
                original
              )
            }), timeout)
        }
        it.effect("restores a mobile viewport", () =>
          Effect.gen(function*() {
            const world = yield* shared(backend)
            const { page } = yield* world.newPage
            yield* goto(world, page, `${world.site.origin}/hello`)
            const original = yield* evaluate(world, page, "() => [innerWidth, innerHeight]")
            yield* Effect.scoped(Effect.gen(function*() {
              yield* world.adapter.declare(
                { _tag: "Page", page },
                {
                  _tag: "Override",
                  override: { _tag: "Viewport", width: 375, height: 667, deviceScaleFactor: 2, mobile: true }
                }
              )
              assert.strictEqual(yield* evaluate(world, page, "() => devicePixelRatio"), 2)
            }))
            assert.deepStrictEqual(yield* evaluate(world, page, "() => [innerWidth, innerHeight]"), original)
          }), timeout)
      }
    )
    prepare()
  })
