/** Storage export must keep typed deadlines, and its cleanup diagnostics must recognize older wrapped deadlines. */
import { assert, describe, it } from "@effect/vitest"
import {
  CookieJar,
  Deadline,
  type Page,
  type PageNavigation,
  Reason,
  type Route,
  StorageState,
  type Target,
  Url,
  UserContext
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Model from "../src/internal/model.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Readable from "../src/internal/readable.ts"
import * as RouteDecision from "../src/internal/routeDecision.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import * as Storage from "../src/internal/storageState.ts"
import { readStorage } from "./integration/slice/sharedContext.ts"

const operation = "UserContext.exportStorageState"
const contextId = "context" as UserContext.Id

for (const step of ["cookies", "realm", "evaluate", "evaluation timer"] as const) {
  it.effect(`preserves the original exportStorageState deadline from ${step}`, () =>
    Effect.gen(function*() {
      let timeout: unknown
      const fail = Effect.flatMap(Operation.record, (record) => {
        timeout = record.timeout(Option.some("The browser didn't answer before the deadline"))
        return Effect.fail(timeout)
      })
      const capabilities = yield* SubscriptionRef.make({ entries: [] })
      // Only the adapter call under test fails; the origin is an ordinary live document.
      const document = "document" as Target.DocumentId
      const runtime = {
        backend: "Firefox",
        model: {
          adapter: {
            capabilities,
            cookies: () => step === "cookies" ? fail : Effect.succeed([]),
            realm: () => step === "realm" ? fail : Effect.succeed("realm"),
            evaluate: () => step === "evaluation timer" ? Effect.never : fail
          },
          pages: {
            get: Effect.succeed([{
              context: contextId,
              state: {
                // No dialog opens: the reads watch the page for one
                changes: Stream.never,
                get: Effect.succeed({
                  status: { _tag: "Open", url: "https://example.com/", document: { id: document } },
                  frames: []
                })
              }
            }])
          },
          document: () => Option.some({ state: { get: Effect.succeed({ url: "https://example.com/" }) } })
        }
      } as unknown as Runtime.Runtime
      const context = { id: contextId } as UserContext.UserContext
      // A context with no history: only its open document's origin is read
      const entry = {} as Model.ContextEntry
      const error = yield* Storage.exportState(runtime, context, entry).pipe(
        Deadline.within("20 millis"),
        Effect.flip
      )
      if (step === "evaluation timer") {
        assert.isTrue(Deadline.isTimeout(error))
        assert.strictEqual((error as Deadline.Timeout).operation, operation)
      } else {
        assert.strictEqual(error as unknown, timeout)
      }
    }).pipe(Operation.named(operation)))
}

const wrapped = (hint: string, method = operation) =>
  Effect.map(Operation.record, (record) =>
    new UserContext.UserContextError({
      operation,
      reason: new Reason.BackendFailure({ kind: "Rejected", method, hint }),
      diagnostics: Operation.diagnostics(record.id)
    }))

for (
  const [hint, method, probes] of [
    [`${operation} timed out while resolving`, operation, true],
    ["Storage access denied", operation, false],
    ["A script threw: timed out while resolving", operation, false],
    ["Page.evaluate timed out while resolving", "Page.evaluate", false]
  ] as const
) {
  it.effect(`readStorage ${probes ? "probes" : "does not probe"} Rejected (${hint})`, () =>
    Effect.scoped(Effect.gen(function*() {
      const error = yield* wrapped(hint, method)
      const records: Array<{ kind: string; payload: any }> = []
      const notes: Array<string> = []
      const calls: Array<string> = []
      const page = {
        evaluate: () =>
          Effect.sync(() => {
            calls.push("evaluate")
            return 2
          }),
        url: Effect.succeed("https://example.com/" as Url.Url),
        goto: () =>
          Effect.sync(() => {
            calls.push("goto")
          })
      } as unknown as Page.Page
      const context = {
        exportStorageState: Effect.fail(error),
        newPage: Effect.succeed(page)
      } as unknown as UserContext.UserContext
      yield* readStorage(
        (found) => Effect.sync(() => void notes.push(...found)),
        context,
        page,
        (kind, payload) => void records.push({ kind, payload })
      )
      for (const { payload } of records) assert.isNumber(payload.millis)
      // The exact release failure's note remains untouched, including its repeated operation name.
      assert.deepStrictEqual(notes, [`storage that couldn't be read: ${operation}: ${method}: Rejected (${hint})`])
      assert.deepStrictEqual(calls, probes ? ["evaluate", "goto", "evaluate"] : [])
      assert.deepStrictEqual(
        records.map(({ kind, payload }) => [kind, payload.probe, payload.outcome]),
        probes
          ? [
            ["stalled-read-probe", "same page answers a trivial script", "answered"],
            ["stalled-read-probe", "new page on the origin answers indexedDB.databases()", "answered"],
            ["stalled-read-probe", "closing that page", "answered"]
          ]
          : []
      )
    })).pipe(Operation.named("Test.readStorage")))
}

describe("seed page reuse and frame-tree resolution", () => {
  const makePageState = (
    url: string,
    frames: ReadonlyArray<Model.FrameEntry> = [],
    navigating: ReadonlyArray<Model.PendingNavigation> = []
  ): Model.PageState => ({
    dialog: Option.none(),
    status: {
      _tag: "Open",
      url: Url.Url.make(url),
      document: { id: "doc-top" as Target.DocumentId, readiness: "complete", lifecycle: "active" },
      prompt: Option.none(),
      undecided: Option.none()
    },
    frames,
    workers: [],
    navigating,
    owner: Option.none(),
    promptHandlers: [],
    chooserHandlers: [],
    routes: [],
    stayed: 0
  })

  const makeHarness = Effect.fnUntraced(function*(options?: {
    readonly partialCookies?: boolean | undefined
    readonly onGoto?: (
      url: string,
      stateRef: SubscriptionRef.SubscriptionRef<Model.PageState>,
      routeHandler: (req: { readonly request: { readonly url: string } }) => Effect.Effect<Route.Decision<any>>
    ) => Effect.Effect<void>
  }) {
    const capabilities = yield* SubscriptionRef.make({
      entries: [
        { name: "storageState.partitioned.crossSiteAncestor", status: "supported" },
        ...(options?.partialCookies === true ? [{ name: "cookies", status: "partial" }] : [])
      ]
    })
    const contextState = yield* SubscriptionRef.make({ closed: Option.none(), pages: [] })
    const contextEntry = {
      id: contextId,
      state: Readable.of(contextState),
      storageReplacing: false
    } as unknown as Model.ContextEntry

    let pagesOpened = 0
    let pagesClosed = 0
    const routesRegistered: Array<{
      readonly pageId: Target.NavigableId
      readonly pattern: Url.Filter
      readonly handler: (paused: { readonly request: { readonly url: string } }) => Effect.Effect<Route.Decision<any>>
    }> = []
    const navigatedUrls: Array<string> = []
    const evaluatedRealms: Array<{ readonly realm: string; readonly fn: string }> = []
    const realmLookups: Array<Target.DocumentId> = []
    const clearedCookies: Array<{ readonly context: UserContext.Id; readonly page?: Target.NavigableId | undefined }> =
      []
    const setCookiesCalls: Array<ReadonlyArray<unknown>> = []

    const runtime = {
      backend: "Firefox",
      model: {
        adapter: {
          capabilities,
          realm: (document: Target.DocumentId) =>
            Effect.sync(() => {
              realmLookups.push(document)
              return `realm:${document}` as Target.RealmId
            }),
          evaluate: (realm: Target.RealmId, call: { readonly functionDeclaration: string }) =>
            Effect.sync(() => {
              evaluatedRealms.push({ realm, fn: call.functionDeclaration })
              return { type: "undefined" }
            }),
          setCookies: (_ctx: UserContext.Id, cookies: ReadonlyArray<unknown>) =>
            Effect.sync(() => {
              setCookiesCalls.push(cookies)
            }),
          clearCookies: (ctx: UserContext.Id, target?: { readonly page: Target.NavigableId }) =>
            Effect.sync(() => {
              clearedCookies.push({ context: ctx, page: target?.page })
            })
        },
        pages: { get: Effect.succeed([]) },
        observeStorageSources: () => Effect.void
      }
    } as unknown as Runtime.Runtime

    const context = {
      id: contextId,
      newPage: Effect.gen(function*() {
        pagesOpened++
        const pageId = `seed-page-${pagesOpened}` as Target.NavigableId
        const stateRef = yield* SubscriptionRef.make(makePageState("about:blank"))
        const pageEntry = {
          id: pageId,
          context: contextId,
          contextEntry,
          state: Readable.of(stateRef)
        } as unknown as Model.PageEntry
        let currentHandler:
          | ((paused: { readonly request: { readonly url: string } }) => Effect.Effect<Route.Decision<any>>)
          | undefined
        const page = {
          id: pageId,
          route: (
            pattern: Url.Filter,
            handler: (paused: { readonly request: { readonly url: string } }) => Effect.Effect<Route.Decision<any>>
          ) =>
            Effect.sync(() => {
              currentHandler = handler
              routesRegistered.push({ pageId, pattern, handler })
              return { remove: Effect.void }
            }),
          goto: Effect.fnUntraced(function*(url: string) {
            navigatedUrls.push(url)
            if (options?.onGoto !== undefined) {
              yield* options.onGoto(url, stateRef, currentHandler!)
            } else {
              yield* SubscriptionRef.set(stateRef, makePageState(url))
            }
          }),
          close: () =>
            Effect.sync(() => {
              pagesClosed++
            })
        } as unknown as Page.Page
        Handles.registerPage(page, { runtime, entry: pageEntry, grant: Option.none() })
        return page
      })
    } as unknown as UserContext.UserContext

    return {
      runtime,
      context,
      contextEntry,
      get pagesOpened() {
        return pagesOpened
      },
      get pagesClosed() {
        return pagesClosed
      },
      routesRegistered,
      navigatedUrls,
      evaluatedRealms,
      realmLookups,
      clearedCookies,
      setCookiesCalls
    }
  })

  it.effect("resolves partitioned seed leaf documents from entry.state.frames with zero engine calls and one route", () =>
    Effect.gen(function*() {
      const routeChecks: Array<{ readonly url: string; readonly tag: string }> = []
      const harness = yield* makeHarness({
        onGoto: Effect.fnUntraced(function*(url, stateRef, handler) {
          const topDecision = RouteDecision.data(yield* handler({ request: { url } }))
          routeChecks.push({ url, tag: topDecision?._tag ?? "unknown" })
          // Unused unpartitioned seed URL is not registered and falls through
          const unused = url.replace(/\/ancestor\/0$/, "")
          const unusedDecision = RouteDecision.data(yield* handler({ request: { url: unused } }))
          routeChecks.push({ url: unused, tag: unusedDecision?._tag ?? "unknown" })
          const middleUrl = "https://storage-state.example/__strider_storage_state__/0/ancestor/1"
          const leafUrl = "https://login.example.com/__strider_storage_state__/0/ancestor/2"
          const middleDecision = RouteDecision.data(yield* handler({ request: { url: middleUrl } }))
          const leafDecision = RouteDecision.data(yield* handler({ request: { url: leafUrl } }))
          routeChecks.push({ url: middleUrl, tag: middleDecision?._tag ?? "unknown" })
          routeChecks.push({ url: leafUrl, tag: leafDecision?._tag ?? "unknown" })
          // Start with an active navigation on the leaf frame, then clear it asynchronously
          const middleId = "frame-middle" as Target.NavigableId
          const leafId = "frame-leaf" as Target.NavigableId
          const frames: ReadonlyArray<Model.FrameEntry> = [
            {
              id: middleId,
              parent: "seed-page-1" as Target.NavigableId,
              document: Option.some("doc-middle" as Target.DocumentId),
              url: Url.Url.make(middleUrl),
              name: Option.none()
            },
            {
              id: leafId,
              parent: middleId,
              document: Option.some("doc-leaf" as Target.DocumentId),
              url: Url.Url.make(leafUrl),
              name: Option.none()
            }
          ]
          yield* SubscriptionRef.set(
            stateRef,
            makePageState(url, frames, [{
              navigation: "nav-leaf" as PageNavigation.Id,
              frame: leafId,
              url: Url.Url.make(leafUrl)
            }])
          )
          yield* Effect.forkChild(
            BrowserClock.sleep(10).pipe(
              Effect.andThen(SubscriptionRef.set(stateRef, makePageState(url, frames, [])))
            )
          )
        })
      })
      const state = new StorageState.StorageState({
        cookies: [],
        origins: [{
          origin: Url.Origin.make("https://login.example.com"),
          topLevelOrigin: Url.Origin.make("https://login.example.com"),
          partition: {
            _tag: "Partitioned",
            topLevelSite: Url.Site.make("https://example.com"),
            crossSiteAncestor: Option.some(true)
          },
          localStorage: [["token", Redacted.make("saved")]],
          indexedDb: []
        }]
      })
      const { id } = yield* Operation.record
      yield* Storage.applyState(harness.runtime, harness.context, state, id)

      assert.strictEqual(harness.pagesOpened, 1)
      assert.strictEqual(harness.pagesClosed, 1)
      assert.strictEqual(harness.routesRegistered.length, 1)
      assert.isTrue(harness.routesRegistered[0]!.pattern instanceof RegExp)
      assert.deepStrictEqual(routeChecks, [
        { url: "https://login.example.com/__strider_storage_state__/0/ancestor/0", tag: "Fulfill" },
        { url: "https://login.example.com/__strider_storage_state__/0", tag: "Fallthrough" },
        { url: "https://storage-state.example/__strider_storage_state__/0/ancestor/1", tag: "Fulfill" },
        { url: "https://login.example.com/__strider_storage_state__/0/ancestor/2", tag: "Fulfill" }
      ])
      // Cleared after seedDocument finishes: previously fulfilled URL falls through now
      const after = RouteDecision.data(
        yield* harness.routesRegistered[0]!.handler({
          request: { url: "https://login.example.com/__strider_storage_state__/0/ancestor/2" }
        })
      )
      assert.strictEqual(after?._tag, "Fallthrough")
      // Zero engine calls: only the leaf document realm was resolved and written
      assert.deepStrictEqual(harness.realmLookups, ["doc-leaf"])
      assert.strictEqual(harness.evaluatedRealms.length, 1)
      assert.strictEqual(harness.evaluatedRealms[0]!.realm, "realm:doc-leaf")
      assert.include(harness.evaluatedRealms[0]!.fn, "writeOrigin")
    }).pipe(Operation.named("Browser.newContext")))

  it.effect("preserves Deadline.Timeout when a partitioned seed leaf document never settles before the deadline", () =>
    Effect.gen(function*() {
      const harness = yield* makeHarness({
        onGoto: (url, stateRef) =>
          // Page stays open at top URL, but the nested leaf frame never commits
          SubscriptionRef.set(stateRef, makePageState(url, []))
      })
      const state = new StorageState.StorageState({
        cookies: [],
        origins: [{
          origin: Url.Origin.make("https://login.example.com"),
          topLevelOrigin: Url.Origin.make("https://login.example.com"),
          partition: {
            _tag: "Partitioned",
            topLevelSite: Url.Site.make("https://example.com"),
            crossSiteAncestor: Option.some(true)
          },
          localStorage: [["token", Redacted.make("saved")]],
          indexedDb: []
        }]
      })
      const { id } = yield* Operation.record
      const error = yield* Storage.applyState(harness.runtime, harness.context, state, id).pipe(
        Deadline.within("25 millis"),
        Effect.flip
      )
      assert.isTrue(Deadline.isTimeout(error))
      assert.strictEqual((error as Deadline.Timeout).operation, "StorageState.apply")
      assert.deepStrictEqual(harness.realmLookups, [])
    }).pipe(Operation.named("Browser.newContext")))

  it.effect("reuses one seed page and one route across clear, partialCookies, and write phases of replaceState", () =>
    Effect.scoped(Effect.gen(function*() {
      const cookieRouteDecisions: Array<string> = []
      const harness = yield* makeHarness({
        partialCookies: true,
        onGoto: Effect.fnUntraced(function*(url, stateRef, handler) {
          const decision = RouteDecision.data(yield* handler({ request: { url } }))
          if (url.includes("/cookies/")) cookieRouteDecisions.push(decision?._tag ?? "unknown")
          yield* SubscriptionRef.set(stateRef, makePageState(url))
        })
      })
      const initial = new StorageState.StorageState({
        cookies: [
          new CookieJar.Cookie({
            name: CookieJar.Name.make("session"),
            value: Redacted.make("old"),
            domain: CookieJar.Domain.make("a.example.com"),
            path: "/",
            expires: Option.none(),
            httpOnly: false,
            secure: true,
            sameSite: Option.none(),
            partitionKey: { _tag: "Unpartitioned" },
            priority: Option.none()
          })
        ],
        origins: [{
          origin: Url.Origin.make("https://a.example.com"),
          partition: { _tag: "Unpartitioned" },
          localStorage: [["k", Redacted.make("old")]],
          indexedDb: []
        }]
      })
      yield* Storage.track(harness.runtime, harness.contextEntry, { state: initial, replaceable: true })
      const next = new StorageState.StorageState({
        cookies: [],
        origins: [{
          origin: Url.Origin.make("https://b.example.com"),
          partition: { _tag: "Unpartitioned" },
          localStorage: [["k", Redacted.make("new")]],
          indexedDb: []
        }]
      })
      yield* Storage.replaceState(harness.runtime, harness.context, harness.contextEntry, next)

      assert.strictEqual(harness.pagesOpened, 1)
      assert.strictEqual(harness.pagesClosed, 1)
      assert.strictEqual(harness.routesRegistered.length, 1)
      assert.isTrue(
        harness.navigatedUrls.some((url) => url.startsWith("https://a.example.com/__strider_storage_state__/clear/"))
      )
      assert.isTrue(
        harness.navigatedUrls.some((url) => url.startsWith("https://a.example.com/__strider_storage_state__/cookies/"))
      )
      assert.isTrue(
        harness.navigatedUrls.some((url) => url.startsWith("https://b.example.com/__strider_storage_state__/write/"))
      )
      assert.isAbove(cookieRouteDecisions.length, 0)
      assert.isTrue(cookieRouteDecisions.every((tag) => tag === "Fulfill"))
      assert.isTrue(harness.clearedCookies.every((call) => call.page === "seed-page-1"))
      assert.isTrue(harness.evaluatedRealms.some((call) => call.fn.includes("clearOrigin")))
      assert.isTrue(harness.evaluatedRealms.some((call) => call.fn.includes("writeOrigin")))
    })).pipe(Operation.named("UserContext.setStorageState")))

  it.effect("opens no seed page in replaceState when neither clear, cookie clearing, nor write needs one", () =>
    Effect.scoped(Effect.gen(function*() {
      const harness = yield* makeHarness({ partialCookies: false })
      yield* Storage.track(harness.runtime, harness.contextEntry, { replaceable: true })
      yield* Storage.replaceState(
        harness.runtime,
        harness.context,
        harness.contextEntry,
        new StorageState.StorageState({ cookies: [], origins: [] })
      )
      assert.strictEqual(harness.pagesOpened, 0)
      assert.strictEqual(harness.routesRegistered.length, 0)
      assert.strictEqual(harness.clearedCookies.length, 1)
      assert.isUndefined(harness.clearedCookies[0]!.page)
    })).pipe(Operation.named("UserContext.setStorageState")))

  it.effect("fails when the seed page closes while waiting for a partitioned leaf frame", () =>
    Effect.gen(function*() {
      const harness = yield* makeHarness({
        onGoto: Effect.fnUntraced(function*(url, stateRef) {
          yield* SubscriptionRef.set(stateRef, makePageState(url, []))
          yield* Effect.forkChild(
            BrowserClock.sleep(10).pipe(
              Effect.andThen(SubscriptionRef.update(stateRef, (current) => ({
                ...current,
                status: {
                  _tag: "Closed",
                  reason: { _tag: "PageClosed", by: "command" }
                } as unknown as Model.PageStatus
              })))
            )
          )
        })
      })
      const state = new StorageState.StorageState({
        cookies: [],
        origins: [{
          origin: Url.Origin.make("https://login.example.com"),
          topLevelOrigin: Url.Origin.make("https://login.example.com"),
          partition: {
            _tag: "Partitioned",
            topLevelSite: Url.Site.make("https://example.com"),
            crossSiteAncestor: Option.some(true)
          },
          localStorage: [["token", Redacted.make("saved")]],
          indexedDb: []
        }]
      })
      const { id } = yield* Operation.record
      const fiber = yield* Effect.forkChild(
        Storage.applyState(harness.runtime, harness.context, state, id).pipe(Effect.flip)
      )
      const error = yield* Fiber.join(fiber)
      assert.isFalse(Deadline.isTimeout(error))
      assert.strictEqual(error._tag, "UserContextError")
      assert.include(error.message, "the page closed")
    }).pipe(Operation.named("Browser.newContext")))
})
