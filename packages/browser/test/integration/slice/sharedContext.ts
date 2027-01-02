/**
 * One context for a suite's cases, checked after each. Stock WebKit starts a browser process for each context, which
 * took most of a case's time, so a suite whose cases keep nothing in their context opens their pages in one
 * (`newPage`) and registers its cases through `guard`.
 *
 * After each passing case, the context must hold no page, popup or worker; no route, grant, init script, emulation or
 * other declaration, its own or the browser's; and no cookie or storage. Where the backend's `cookies` capability is
 * `supported` (CDP and BiDi), the context's cookies are listed once, after the case. Where it isn't (stock WebKit,
 * which reports only what its open pages hold), the cookies and the storage of the documents open in the context are
 * also exported from each of the case's pages as it closes (under a detached 5-second deadline). Nor may any origin a
 * document of the context committed at, under the top-level origin that partitions it, hold `localStorage`, IndexedDB
 * or a service-worker registration: each is read from the live realms of the closing page and its frames, a top-level
 * origin none of them reads by navigating the page back to it (or, once the case's pages are gone, a page opened for
 * it), and registrations by asking the origin, since Firefox and stock WebKit don't list service workers among a
 * context's workers. On every backend each of the case's pages is read this way as it closes, under a detached 5-second
 * deadline. A case that leaves anything fails, naming what it left, and the next case gets a new context, so one case's
 * leftovers don't fail the rest.
 *
 * Where there is no export, a document already open on the closing page that isn't read before that deadline fails the
 * case too, as storage that couldn't be read, after the probes of `probeStalledRead`. Running out of time later, while
 * navigating back or reading the document that leads to, doesn't fail it, and neither does a read that fails quickly:
 * the origin is read again from a new document where it can be, and otherwise stays unread, which, like any partition
 * no live realm could read, such as a gone frame's, only gets the next case a new context. That includes, on Chromium
 * and Firefox, a cross-origin frame whose read fails, as where it replaced its own storage: there is no new document to
 * read it from, and no export to name it.
 *
 * A case that skips itself (`context.skip()`) is checked as a passing one is, so it keeps the context when it left
 * nothing, and fails, naming what it left, when it did. One that also fails some other way, as in a finalizer after it
 * skipped, is a failed case: the context is reset, and it fails with the other failures alone rather than being
 * reported skipped.
 *
 * A case that fails or is interrupted resets the shared context uninterruptibly (`reset`), draining notes and replacing
 * the context (recycling the browser if at the page limit) without probing old origins or reading cookies, and without
 * masking the case's own failure. `newPage`'s finalizer skips its reads (the export, `shared.read` and stalled-read
 * probes) only when the scope exits with an interrupt; if the scope began closing with a non-interrupted exit and an
 * interrupt arrives during an earlier finalizer or during the storage read, `newPage`'s finalizer still receives that
 * non-interrupted exit and runs its bounded read and probes while `guard`'s `exclusive` turn lock holds the next
 * guarded case until `reset` completes. Concurrent recovery after a failed `reset` is serialized through one
 * acquisition so callers share the replacement context.
 */
import { assert, type Vitest } from "@effect/vitest"
import { Browser, Deadline, type Page, type StorageState, UserContext } from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type { TestContext, TestOptions } from "vitest"
import type * as Adapter from "../../../src/internal/adapter.ts"
import type * as BoundedAdapter from "../../../src/internal/boundedAdapter.ts"
import * as BrowserClock from "../../../src/internal/browserClock.ts"
import * as Handles from "../../../src/internal/handles.ts"
import * as Operation from "../../../src/internal/operation.ts"
import * as StorageStates from "../../../src/internal/storageState.ts"
import type * as Target from "../../../src/Target.ts"
import { connection, type Record as TraceRecord } from "../failureTrace.ts"
import * as StorageLeft from "../storageLeft.ts"
import { Recycler } from "./recycledBrowser.ts"

/** A declaration in force, on a context or the whole browser. */
interface Declared {
  readonly on: string
  readonly what: string
}

const onBrowser = "the browser"

const describeDeclaration = (declaration: Adapter.Declaration): string =>
  declaration._tag === "Override" ? `a ${declaration.override._tag} override` : `a ${declaration._tag} declaration`

const behindOf = (context: UserContext.UserContext) => {
  const target = Handles.target(context)
  if (target._tag !== "UserContext") throw new Error("The shared context's handle is a page's")
  return target.behind
}

/**
 * Keeps the declarations in force, as the adapter is asked for them, each until its scope ends. Every declaration L1
 * makes, a route's intercept, an init script, an emulation or a clock, goes through the model's adapter.
 */
const watchDeclarations = (adapter: BoundedAdapter.Bounded, declared: Set<Declared>) => {
  const declare = adapter.declare
  ;(adapter as { declare: typeof declare }).declare = (scope, declaration) => {
    const on = scope._tag === "UserContext" ? scope.context : scope._tag === "Browser" ? onBrowser : undefined
    return declare(scope, declaration).pipe(
      Effect.tap(() =>
        on === undefined ? Effect.void : Effect.acquireRelease(
          Effect.sync(() => {
            const entry: Declared = { on, what: describeDeclaration(declaration) }
            declared.add(entry)
            return entry
          }),
          (entry) => Effect.sync(() => declared.delete(entry))
        )
      )
    )
  }
}

/** What a storage state holds: its cookies, and each origin's `localStorage` and IndexedDB. */
const stored = (state: StorageState.StorageState): ReadonlyArray<string> => [
  ...state.cookies.map((cookie) => `a cookie ${cookie.name} for ${cookie.domain}`),
  ...state.origins.flatMap((origin) => [
    ...(origin.localStorage.length > 0
      ? [`${origin.localStorage.length} localStorage item(s) on ${origin.origin}`]
      : []),
    ...(origin.indexedDb.length > 0 ? [`${origin.indexedDb.length} IndexedDB database(s) on ${origin.origin}`] : [])
  ])
]

interface Held {
  readonly context: UserContext.UserContext
  readonly scope: Scope.Closeable
  /** The declarations made with the context, which are its own for its life. */
  readonly baseline: ReadonlySet<Declared>
  /** Each http(s) partition a document of the context committed at and no read has covered since. */
  readonly committed: Map<string, StorageLeft.Partition>
}

/** What a page's storage read has done so far, kept where running out of time can't discard it. */
interface Progress {
  /** What each read that answered found. */
  readonly found: Array<string>
  /** How many documents already open on the page haven't been read; `undefined` before they are listed. */
  open: number | undefined
}

const readInto = Effect.fnUntraced(
  function*(held: Held, page: Page.Page, progress: Progress) {
    const record = yield* Operation.record
    return yield* record.bound(Effect.gen(function*() {
      const target = Handles.target(page)
      if (target._tag !== "Page") {
        progress.open = 0
        return undefined
      }
      const { entry, runtime } = target.behind
      const { model } = runtime
      const pending = Array.from(held.committed.values())
      const realmOf = Effect.fnUntraced(function*(navigable: Target.NavigableId) {
        if (record.left() <= 0) return undefined
        const document = yield* model.documentOf(navigable)
        if (Option.isNone(document)) return undefined
        return yield* model.adapter.realm(document.value, { _tag: "Main" }).pipe(Effect.orElseSucceed(() => undefined))
      })
      const state = yield* entry.state.get
      const realms: Array<{ readonly realm: Target.RealmId; readonly frame: boolean }> = []
      for (
        const { id, frame } of [{ id: entry.id, frame: false }, ...state.frames.map(({ id }) => ({ id, frame: true }))]
      ) {
        if (record.left() <= 0) break
        const realm = yield* realmOf(id)
        if (realm !== undefined) realms.push({ realm, frame })
      }
      if (record.left() <= 0) return yield* Effect.fail(record.timeout(Option.none()))
      const top = yield* page.url.pipe(
        Effect.map((url) => new URL(String(url)).origin),
        Effect.orElseSucceed(() => undefined)
      )
      progress.open = realms.length
      // `storageLeft` reads the open documents first, then those the page is navigated back to
      let reads = 0
      const result = yield* StorageLeft.storageLeft({
        committed: pending,
        realms,
        top,
        read: (realm) =>
          Effect.suspend(() => {
            if (record.left() <= 0) return Effect.succeed(undefined)
            const open = reads++ < realms.length
            return Effect.tap(StorageLeft.readRealm(model.adapter.evaluate, realm), (read) =>
              Effect.sync(() => {
                // A read that failed because the time ran out left its document unread
                if (open && (read !== undefined || record.left() > 0)) progress.open!--
                if (read !== undefined && (!open || top !== undefined)) progress.found.push(...read.found)
              }))
          }),
        navigateBack: (origin) =>
          Effect.suspend(() =>
            record.left() <= 0
              ? Effect.succeed(undefined)
              : Effect.andThen(page.goto(`${origin}/`, { waitUntil: "commit" }), realmOf(entry.id))
          )
      })
      const unread = new Set(result.unread.map(StorageLeft.keyOf))
      for (const partition of pending) {
        const key = StorageLeft.keyOf(partition)
        if (!unread.has(key)) held.committed.delete(key)
      }
      return record.left() <= 0 ? record.timeout(Option.none()) : undefined
    }))
  },
  Operation.named("Test.sharedContextStorage"),
  Deadline.within("5 seconds"),
  Effect.catchTag("InvalidInput", Effect.die)
)

/**
 * Reads, from a page about to close, the storage of the partitions its context committed documents at
 * (`StorageLeft.storageLeft`): from the live realms of the page and its frames, then each top-level origin none of
 * them read by navigating the page back to it. Runs under its own detached 5-second deadline; a read that runs out of
 * time stops without issuing a late navigation and leaves unread partitions pending so `settle` replaces the context.
 * What was read before then is returned all the same. The timeout is returned as `stalled` only where a document that
 * was already open went unread: a navigation back, or the read of the document it led to, only leaves its origin
 * pending.
 */
const readPage = Effect.fnUntraced(
  function*(held: Held, page: Page.Page) {
    const progress: Progress = { found: [], open: undefined }
    const error = yield* readInto(held, page, progress).pipe(Effect.catch((error) => Effect.succeed(error)))
    const found: ReadonlyArray<string> = progress.found
    return { found, stalled: progress.open !== 0 && isStalledRead(error) ? error : undefined }
  },
  Operation.detached
)

export class Shared extends Context.Service<Shared, {
  readonly current: Effect.Effect<UserContext.UserContext>
  /** Serializes guarded cases so a case cannot start before its predecessor finishes teardown and `reset`. */
  readonly exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Whether a page's close also exports the context's cookies and storage: where `cookies` isn't `supported`. */
  readonly exportsStorage: boolean
  /**
   * Reads, from a case's page about to close, the storage its context's documents committed at, and notes what it
   * holds. Returns the error, which it doesn't note, where a document already open went unread for lack of time.
   */
  readonly read: (page: Page.Page) => Effect.Effect<Error | undefined>
  /** The scope that lives as long as the suite: background work the harness still owns runs in it. */
  readonly owner: Scope.Scope
  /** Records what a case's page found in the context as it closed. */
  readonly note: (found: ReadonlyArray<string>) => Effect.Effect<void>
  /** What the last case left, after which the cases get a new context if it left anything. */
  readonly settle: Effect.Effect<ReadonlyArray<string>, unknown>
  /** Drains notes and replaces the shared context without probing old origins or reading cookies. */
  readonly reset: Effect.Effect<void, unknown>
}>()("slice/Shared") {}

/** The shared context, over a backend the layer gives the cases too. */
export const layer = <E>(backend: Layer.Layer<Browser.Browser, E>) =>
  Layer.effect(
    Shared,
    Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const outer = yield* Effect.scope
      const cookieSupport = (yield* browser.capabilities).entries.find((entry) => entry.name === "cookies")?.status
      // Set when the suite runs over `recycling` (Firefox): its browser is replaced in `settle`, `reset`, or recovery `open`, after the case's scope has closed, once it has opened 100 pages (or a prior relaunch failed) and nothing the harness owns is live (pages Firefox opens itself don't count).
      const recycler = yield* Effect.serviceOption(Recycler)
      const declared = new Set<Declared>()
      const watched = new WeakSet<object>()
      const turn = Semaphore.makeUnsafe(1)
      const openLock = Semaphore.makeUnsafe(1)
      const open = Effect.gen(function*() {
        if (Option.isSome(recycler)) yield* recycler.value.run
        const scope = yield* Scope.fork(outer)
        return yield* Effect.gen(function*() {
          const context = yield* browser.newContext().pipe(Scope.provide(scope))
          // A replaced browser has a new adapter: the declaration watch goes onto each one, once.
          const adapter = behindOf(context).runtime.model.adapter
          if (!watched.has(adapter)) {
            watchDeclarations(adapter, declared)
            watched.add(adapter)
          }
          // Every origin a document of the context commits at, under the top-level origin that partitions it
          const committed = new Map<string, StorageLeft.Partition>()
          yield* behindOf(context).runtime.model.observeStorageSources(
            behindOf(context).entry,
            (origins, cookieOnly) => {
              const origin = origins.at(-1)
              if (cookieOnly === true || origin === undefined || !StorageLeft.holdsStorage(origin)) return
              const partition = { origin, top: origins[0]! }
              committed.set(StorageLeft.keyOf(partition), partition)
            }
          ).pipe(Scope.provide(scope))
          return { context, scope, baseline: new Set(declared), committed } satisfies Held
        }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)))
      }).pipe(Operation.detached)
      let held: Held | undefined = yield* open
      const notes: Array<string> = []

      const shouldRecycle = Effect.gen(function*() {
        if (Option.isNone(recycler)) return false
        const stats = yield* recycler.value.stats
        return stats.pages >= stats.limit
      })

      const ensureOpen = openLock.withPermits(1)(
        Effect.uninterruptible(Effect.gen(function*() {
          if (held !== undefined) return held
          held = yield* open
          return held
        }))
      )

      const replace = openLock.withPermits(1)(
        Effect.uninterruptible(Effect.gen(function*() {
          const previous = held
          held = undefined
          if (previous !== undefined) {
            const closed = yield* Effect.exit(Scope.close(previous.scope, Exit.void))
            if (Exit.isFailure(closed)) {
              yield* Effect.logError("Shared context disposal failed", closed.cause)
            }
          }
          held = yield* open
        }))
      )

      const left = Effect.fnUntraced(function*(current: Held) {
        const found = notes.splice(0)
        const { entry } = behindOf(current.context)
        const state = yield* entry.state.get
        const pages = yield* current.context.pages
        if (pages.length > 0) {
          const urls = yield* Effect.forEach(pages, (page) => Effect.map(page.url, String))
          found.push(`${pages.length} page(s) open, at ${urls.join(", ")}`)
        }
        const workers = yield* current.context.workers
        if (workers.length > 0) {
          found.push(`${workers.length} worker(s), at ${workers.map((worker) => String(worker.url)).join(", ")}`)
        }
        if (state.routes.length > 0) found.push(`${state.routes.length} route(s) on the context`)
        for (const grant of state.grants) found.push(`a grant of ${grant.permissions.join(", ")} to ${grant.origin}`)
        for (const declaration of declared) {
          if (current.baseline.has(declaration)) continue
          if (declaration.on === entry.id) found.push(`${declaration.what} on the context`)
          else if (declaration.on === onBrowser) found.push(`${declaration.what} on the browser`)
        }
        const cookies = yield* current.context.cookies.list.pipe(Deadline.within("5 seconds"), Operation.detached)
        found.push(...cookies.map((cookie) => `a cookie ${cookie.name} for ${cookie.domain}`))
        return [...new Set(found)]
      })

      return Shared.of({
        current: Effect.suspend(() =>
          held !== undefined
            ? Effect.succeed(held.context)
            : Effect.map(ensureOpen.pipe(Effect.orDie), (opened) => opened.context)
        ),
        exclusive: (effect) => turn.withPermits(1)(effect),
        owner: outer,
        exportsStorage: cookieSupport !== "supported",
        note: (found) => Effect.sync(() => void notes.push(...found)),
        read: (page) =>
          Effect.suspend(() => {
            const current = held
            return current === undefined
              ? Effect.succeed(undefined)
              : Effect.map(readPage(current, page), ({ found, stalled }) => {
                notes.push(...found)
                return stalled
              })
          }),
        reset: Effect.uninterruptible(Effect.gen(function*() {
          notes.length = 0
          yield* replace
        })),
        settle: Effect.uninterruptible(Effect.gen(function*() {
          const current = held
          if (current === undefined) {
            const found = notes.splice(0)
            yield* replace
            return [...new Set(found)]
          }
          // A top-level origin no closing page read, as one whose page the case closed itself, is read from a page
          // opened for it
          if (Array.from(current.committed.values()).some((partition) => partition.origin === partition.top)) {
            const read = yield* Effect.exit(
              Effect.scoped(
                Effect.flatMap(
                  current.context.newPage.pipe(Deadline.within("5 seconds"), Operation.detached),
                  (page) => readPage(current, page)
                )
              )
            )
            if (Exit.isSuccess(read)) notes.push(...read.value.found)
          }
          // What no read reached, such as a gone frame's partition under another top, isolates the case by a new
          // context, without failing it
          const unread = current.committed.size > 0
          const checked = yield* Effect.exit(left(current))
          const recycle = yield* shouldRecycle
          if (Exit.isFailure(checked)) {
            const replaced = yield* Effect.exit(replace)
            if (Exit.isFailure(replaced)) {
              yield* Effect.logError("Shared context replacement failed", replaced.cause)
            }
            return yield* checked
          }
          const found = checked.value
          if (found.length > 0 || unread || recycle) {
            yield* replace
          }
          return found
        }))
      })
    })
  ).pipe(Layer.provideMerge(backend))

/** How long each probe after a stalled storage read, and the closing of its page, may take. */
const probeDeadline = "2 seconds"
const probeDeadlineDuration = Duration.seconds(2)

/** Whether a failed storage read is the page not answering before its deadline, rather than any other failure. */
export const isStalledRead = (error: unknown): boolean =>
  Deadline.isTimeout(error) ||
  (error instanceof Error && error.message.includes("The page didn't answer before the deadline")) ||
  (error instanceof UserContext.UserContextError &&
    error.operation === "UserContext.exportStorageState" &&
    error.reason._tag === "BackendFailure" &&
    error.reason.kind === "Rejected" &&
    error.reason.method === "UserContext.exportStorageState" &&
    error.reason.hint === "UserContext.exportStorageState timed out while resolving")

/**
 * Runs one probe and records how it ended and how long it took; never fails. The probe is an operation under its own
 * `probeDeadline`, and also raced against that long on the browser's clock, so a step no deadline reaches, such as
 * a page's release, can't outlast it.
 */
const probed = Effect.fnUntraced(function*<A, E>(record: TraceRecord, probe: string, effect: Effect.Effect<A, E>) {
  const started = Date.now()
  const exit = yield* Effect.exit(
    effect.pipe(Deadline.within(probeDeadline), BrowserClock.timeoutOption(Duration.toMillis(probeDeadlineDuration)))
  )
  const outcome = Exit.isSuccess(exit)
    ? Option.isSome(exit.value) ? "answered" : "timed out"
    : isStalledRead(Cause.squash(exit.cause))
    ? "timed out"
    : `failed: ${Cause.pretty(exit.cause).split("\n")[0]}`
  record("stalled-read-probe", { probe, outcome, millis: Date.now() - started })
})

/**
 * After a page's storage read didn't answer in time, asks the browser two more things and records the answers, with
 * how long each took, in the failure trace (every backend runs it): whether the same page still answers a trivial
 * script, and whether a new page in the same context, on the stalled page's origin, answers `indexedDB.databases()`.
 * Each gets a budget of its own, whatever deadline encloses the read, and none changes the outcome. The new page's
 * close is waited for only that long; it continues on a fiber of `owner` (the current scope if none is given).
 */
export const probeStalledRead = Effect.fnUntraced(
  function*(
    context: UserContext.UserContext,
    page: Page.Page,
    record: TraceRecord,
    owner?: Scope.Scope
  ) {
    yield* probed(record, "same page answers a trivial script", page.evaluate(() => 1 + 1))
    const origin = yield* page.url.pipe(
      Effect.map((url) => new URL(String(url)).origin),
      Effect.orElseSucceed(() => "null")
    )
    if (origin === "null") {
      record("stalled-read-probe", {
        probe: "new page on the origin answers indexedDB.databases()",
        outcome: "skipped: no origin"
      })
      return
    }
    const scope = yield* Scope.make()
    yield* probed(
      record,
      "new page on the origin answers indexedDB.databases()",
      Effect.gen(function*() {
        const fresh = yield* context.newPage.pipe(Scope.provide(scope))
        yield* fresh.goto(origin, { waitUntil: "load" })
        return yield* fresh.evaluate(async () => (await indexedDB.databases()).length)
      })
    )
    // Releasing a page isn't an operation under any deadline, so it runs on a fiber of the owner's scope, which
    // outlives this wait and is settled when that scope closes
    const closing = yield* Effect.forkIn(
      Scope.close(scope, Exit.void).pipe(Operation.detached),
      owner ?? (yield* Effect.scope)
    )
    yield* probed(record, "closing that page", Fiber.join(closing))
  },
  (effect) => Effect.ignore(effect).pipe(Operation.detached)
)

/**
 * The context's cookies and the storage of the origins its documents have open. An export would also read every
 * origin the context saw before, from a page of its own, after every case; `StorageLeft` checks those. A handle this
 * package didn't make, such as a test's stand-in, exports as it says.
 */
const openStorage = (context: UserContext.UserContext) => {
  let target: ReturnType<typeof Handles.target>
  try {
    target = Handles.target(context)
  } catch {
    return context.exportStorageState
  }
  return target._tag === "UserContext"
    ? StorageStates.exportState(target.behind.runtime, context, target.behind.entry, { history: false })
    : context.exportStorageState
}

/**
 * Notes a closing page's storage as unreadable, and why; where the page didn't answer in time, after the probes of
 * `probeStalledRead` have recorded what they found.
 */
const noteUnreadable =
  (
    note: (found: ReadonlyArray<string>) => Effect.Effect<void>,
    context: UserContext.UserContext,
    page: Page.Page,
    record: TraceRecord,
    owner?: Scope.Scope
  ) =>
  (error: Error) =>
    (isStalledRead(error) ? probeStalledRead(context, page, record, owner) : Effect.void).pipe(
      Effect.andThen(note([`storage that couldn't be read: ${error.message}`]))
    )

/**
 * Exports the context's cookies and the storage of its open documents from a closing page and notes what they hold,
 * for a backend that reports only what its open pages hold. A read that fails or times out is noted as unreadable; a
 * page that's gone (`TargetGone`) is ignored.
 */
export const readStorage = (
  note: (found: ReadonlyArray<string>) => Effect.Effect<void>,
  context: UserContext.UserContext,
  page: Page.Page,
  record: TraceRecord,
  deadline: Duration.Input = "5 seconds",
  owner?: Scope.Scope
) =>
  openStorage(context).pipe(
    Deadline.within(deadline),
    Effect.flatMap((state) => note(stored(state))),
    Effect.catchTag("TargetGone", () => Effect.void),
    Effect.catch(noteUnreadable(note, context, page, record, owner))
  )

/** The shared context itself, for a case that declares on it; what it declares must end with the case's scope. */
export const current = Effect.gen(function*() {
  const shared = yield* Shared
  return yield* shared.current
})

/**
 * A page in the shared context, closed with the scope. Before it closes, under a detached 5-second deadline, the
 * storage of the documents its context committed at is read through it (`shared.read`). Where `cookies` isn't
 * `supported`, the context's cookies and storage are first exported from it (`readStorage`, with a 5-second deadline of
 * its own), which notes a timeout or a failure as unreadable but ignores a page that's gone, and a `shared.read` that
 * runs out of time is left to that export to report. Elsewhere one that runs out of time with an open document unread
 * is noted as unreadable here; a read that fails quickly isn't, and leaves its origin for another read. The finalizer
 * skips all of these, and the stalled-read probes, only when the scope exits with an interrupt; if the scope began
 * closing with a non-interrupted exit and an interrupt arrives during an earlier finalizer or during a read, the
 * finalizer still receives that non-interrupted exit and runs its bounded reads and probes while `guard`'s `exclusive`
 * turn lock holds the next guarded case until `reset` completes.
 */
export const newPage = Effect.gen(function*() {
  const shared = yield* Shared
  const context = yield* shared.current
  const page = yield* context.newPage
  yield* Effect.addFinalizer((exit) => {
    if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) return Effect.void
    const record = connection("shared-context")
    return shared.exportsStorage
      ? readStorage(shared.note, context, page, record, "5 seconds", shared.owner).pipe(
        Operation.detached,
        Effect.andThen(shared.read(page)),
        Effect.asVoid
      )
      : Effect.flatMap(shared.read(page), (stalled) =>
        stalled === undefined
          ? Effect.void
          : noteUnreadable(shared.note, context, page, record, shared.owner)(stalled))
  })
  return page
})

/** Whether a reason for a case's failure is the one Vitest's `context.skip()` throws to stop the case. */
const isSkip = (reason: Cause.Reason<unknown>): boolean =>
  Cause.isDieReason(reason) && (reason.defect as { readonly code?: unknown } | null)?.code === "VITEST_PENDING"

/**
 * The suite's cases, serialized through `Shared.exclusive` and checked once each case's scope has closed: a passing or
 * skipped case that left anything in the shared context fails, naming what it left, and a skipped one that left nothing
 * is still reported skipped. A case that failed or was interrupted resets the shared context uninterruptibly before
 * releasing the turn, so even if teardown outlasts Vitest's hook timeout the next guarded case waits for `reset` to
 * finish, and reports its own failure; if it had also skipped, it fails with its other failures, not as skipped.
 */
export const guard = <R>(it: { readonly effect: Vitest.Tester<R | Shared | Scope.Scope> }) => ({
  effect: <A, E>(
    name: string,
    self: (context: TestContext) => Effect.Effect<A, E, R | Shared | Scope.Scope>,
    timeout?: number | TestOptions
  ) =>
    it.effect(name, (context) =>
      Effect.flatMap(Effect.service(Shared), (shared) =>
        shared.exclusive(
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              const exit = yield* Effect.exit(restore(Effect.scoped(self(context))))
              const reasons = Exit.isFailure(exit) ? exit.cause.reasons : []
              const failures = reasons.filter((reason) => !isSkip(reason))
              const skipped = failures.length < reasons.length
              // Resets or checks the context, and fails where the case has to fail with something other than its own exit
              const checked = failures.length > 0
                ? Effect.gen(function*() {
                  const reset = yield* Effect.exit(shared.reset)
                  if (Exit.isFailure(reset)) {
                    yield* Effect.logError("Shared context reset failed", reset.cause)
                  }
                  // Without the skip, which Vitest would report in place of the failures
                  if (skipped) return yield* Effect.failCause(Cause.fromReasons(failures))
                })
                : Effect.flatMap(
                  shared.settle,
                  (left) =>
                    Effect.sync(() =>
                      assert.deepStrictEqual(left, [], `"${name}" left in the shared context: ${left.join("; ")}`)
                    )
                )
              // `skip` marked the result pending, which Vitest reports as skipped whatever is thrown after
              yield* skipped
                // The check is uninterruptible, so an interrupt that arrived during it, as Vitest's timeout does, is let
                // through here, while `pending` can still be cleared
                ? Effect.onError(Effect.andThen(checked, restore(Effect.void)), () =>
                  Effect.sync(() => {
                    // Set by `skip`, and left out of `TaskResult`'s public type
                    ;(context.task.result as unknown as { pending: boolean }).pending = false
                  }))
                : checked
              return yield* exit
            })
          )
        )), timeout)
})
