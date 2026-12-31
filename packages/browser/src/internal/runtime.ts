/**
 * What the public objects of one connection share: the model, the backend's name for errors, and a channel to
 * the engine in a page's current document.
 *
 * A request goes to the engine in the utility world of the page's active document, or of a frame's, which a
 * locator's frame boundaries lead to: each iframe on the way is found by the engine of
 * the document it is in, and the adapter names the frame it holds. The engine is installed in a document on first
 * use; when a document on the way changes under a request (a navigation committed, the realm went), the request
 * goes again from the page's document, within the operation's deadline. A round that may already have applied
 * an action fails instead: its lost reply cannot establish whether the action happened. A frame that isn't there
 * yet is a request that matches nothing.
 *
 * A dialog pauses its page, and on some backends every evaluation with it. A request waits for
 * a dialog that a handler or the policy is deciding, within its deadline, and fails at once with
 * `PromptBlocking` when the page has one nothing will decide.
 */
import * as Cache from "effect/Cache"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as FileSystem from "effect/FileSystem"
import * as Filter from "effect/Filter"
import * as Option from "effect/Option"
import type * as Path from "effect/Path"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as BrowserWorker from "../BrowserWorker.ts"
import * as Deadline from "../Deadline.ts"
import * as Diagnostics from "../Diagnostics.ts"
import type * as Download from "../Download.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import type * as NetworkConnection from "../NetworkConnection.ts"
import type * as Page from "../Page.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import * as Reason from "../Reason.ts"
import * as Target from "../Target.ts"
import type * as Url from "../Url.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import type * as Clock from "./clock.ts"
import * as Engine from "./engine.ts"
import type * as Geometry from "./geometry.ts"
import * as Matrix from "./matrix.ts"
import type * as Model from "./model.ts"
import * as Navigated from "./navigated.ts"
import * as Operation from "./operation.ts"
import * as SetupWait from "./setupWait.ts"
import * as Spans from "./spans.ts"

/** The utility world the engine runs in. */
export const utilityWorld: Adapter.World = { _tag: "Isolated", name: "__strider_utility__" }

/** Whether the backend makes no worlds, as stock WebKit's inspector doesn't (QUIRKS.md, Q194). */
const makesNoWorlds = (runtime: { readonly model: Model.Model }): Effect.Effect<boolean> =>
  Effect.map(
    SubscriptionRef.get(runtime.model.adapter.capabilities),
    (capabilities) =>
      capabilities.entries.some((entry) => entry.name === "isolatedWorlds" && entry.status === "unsupported")
  )

/** The world the engine runs in: its own, or the page's where the backend makes no worlds. */
export const engineWorld = (runtime: { readonly model: Model.Model }): Effect.Effect<Adapter.World> =>
  Effect.map(makesNoWorlds(runtime), (none): Adapter.World => none ? { _tag: "Main" } : utilityWorld)

/**
 * The world the library's own reads run in, such as storage's: `world`, or the page's where the backend makes no
 * worlds. A caller's function never moves there: `evaluate` fails with `Unsupported` instead.
 */
export const ownWorld = (runtime: Runtime, world: Adapter.World): Effect.Effect<Adapter.World> =>
  Effect.map(makesNoWorlds(runtime), (none): Adapter.World => none ? { _tag: "Main" } : world)

export interface Runtime {
  readonly model: Model.Model
  /** The backend, as errors name it: the browser's product. */
  readonly backend: string
  /**
   * The connection's handle for a page it controls for its life, the same each time, made on first use and kept as
   * long as the page's entry is: one it created, or one in a context it created; `None` for any other page.
   */
  readonly page: (entry: Model.PageEntry) => Option.Option<Page.Page>
  /**
   * The connection's handle for any page: the `Page`, for one it controls for life, or an observed handle, the same
   * each time.
   */
  readonly observed: (entry: Model.PageEntry) => Page.ObservedPage
  /** The connection's handle for a download, the same each time. */
  readonly download: (entry: Model.DownloadEntry) => Download.Download
  /** The connection's handle for a worker, the same each time. */
  readonly worker: (entry: Model.WorkerEntry) => BrowserWorker.BrowserWorker
  /** The connection's handle for a WebSocket or EventSource, the same each time. */
  readonly connection: (entry: Model.ConnectionEntry) => NetworkConnection.NetworkConnection
  /** The program's file system, which a launched browser shares: a download is copied out with it. */
  readonly fileSystem: Option.Option<FileSystem.FileSystem>
  /** Effect's `Path`, which a relative local file path is resolved with. */
  readonly path: Option.Option<Path.Path>
  /** Where the engine is installed, per document (`makeEngineRealms`). */
  readonly engineRealms: EngineRealms
  /** Unique scope prefix for this connection's stray pointer guards, isolating independent connections. */
  readonly guardScope: string
  /** The page clocks installed, by the page or context that owns each. */
  readonly timelines: Clock.Timelines
  /**
   * A navigation's outcome as `goto` reports it (`navigation.ts`), for `PageNavigation`, which can't import `Page`
   * without a load cycle.
   */
  readonly settle: (
    operation: string,
    navigation: PageNavigation.Id,
    page: Target.NavigableId,
    frame: Target.NavigableId,
    url: Option.Option<Url.Url>,
    at: Url.Url,
    outcome: Adapter.NavigationOutcome,
    id: Diagnostics.OperationId
  ) => Effect.Effect<PageNavigation.PageNavigation, Page.PageError>
}

/**
 * How long a round of checks in the page may wait for its condition: a second at most, and in the operation's last
 * second half of what's left, so the round's answer, with what it saw, comes back before the deadline does.
 */
export const roundCap = (left: number): number => Math.max(0, left > 1000 ? 1000 : left / 2)

export type Navigating = { readonly _tag: "Navigating"; readonly frame: Target.NavigableId }

/** Why a request to the engine didn't get an answer. */
export type SendFailure =
  | Exclude<Operation.Failure, { readonly _tag: "Timeout" }>
  | { readonly _tag: "Reason"; readonly reason: Reason.PromptBlocking }
  /**
   * The deadline passed; `hint` says why when the page never had a document to send to, and `error` is the
   * operation's `Timeout` when a wait outside the page ran out.
   */
  | {
    readonly _tag: "Deadline"
    readonly hint?: string | undefined
    readonly error?: Deadline.Timeout | undefined
    readonly pendingNavigation?: true | undefined
  }

/** The reason for an operation on a page whose open dialog nothing will decide. */
export const promptBlocking = (prompt: Model.UndecidedPrompt, dispatched: boolean): Reason.PromptBlocking =>
  new Reason.PromptBlocking({
    kind: prompt.kind,
    text: prompt.text,
    hint: `${
      dispatched ? "The input reached the page and opened it. " : ""
    }The context's dialogs policy is "leaveOpen" and no handler was registered when it opened; register Dialog.handle before the action that opens it`
  })

/**
 * Fails when the page has an open dialog nothing will decide, now or later: raced against an operation, it
 * ends the operation at once rather than at its deadline.
 */
export const promptBlocked = (page: Model.PageEntry, dispatched = false, blocks: () => boolean = () => true) =>
  page.state.changes.pipe(
    Stream.filterMap(
      Filter.fromPredicateOption(({ status }) =>
        status._tag === "Open" && Option.isSome(status.undecided) && blocks() ? status.undecided : Option.none()
      )
    ),
    Stream.runHead,
    Effect.flatMap(Option.match({
      onNone: () => Effect.never,
      onSome: (prompt) => Effect.fail<SendFailure>({ _tag: "Reason", reason: promptBlocking(prompt, dispatched) })
    }))
  )

const gone = (target: Target.Description, reason: Target.CloseReason, id: Diagnostics.OperationId): SendFailure => ({
  _tag: "Gone",
  error: new Target.TargetGone({ target, reason, diagnostics: Operation.diagnostics(id) })
})

/**
 * The latest cross-document navigation currently under way in `frame` or any of its ancestors up to `page` (always
 * including `page`), or `undefined` when none is pending. A child frame's navigation does not block its parent or
 * sibling frames; an ancestor's or the main frame's blocks every descendant frame.
 */
export const pendingNavigation = Navigated.pendingNavigation

/**
 * The pending cross-document navigation holding `frame` when `frame` is a child frame and the page's main frame is
 * not itself navigating (so unrelated frames on the page can still accept input), or `undefined` otherwise.
 */
export const childPendingNavigation = Navigated.childPendingNavigation

/** The timeout hint naming a pending cross-document navigation, its URL redacted under `preset`. */
export const pendingNavigationHint = (
  page: Model.PageEntry,
  pending: Model.PendingNavigation,
  preset: Diagnostics.Preset
): string => {
  const noun = pending.frame === page.id ? "page" : "frame"
  const shown = pending.url === "" ? "" : Spans.redactUrl(pending.url, preset)
  return shown === ""
    ? `Waiting for the ${noun}'s pending navigation (${pending.navigation}) to end`
    : `Waiting for the ${noun}'s pending navigation to "${shown}" (${pending.navigation}) to end`
}

/**
 * Succeeds with `None` as soon as a cross-document navigation is pending in `frame` or any of its ancestors.
 * Raced against pure-read routed calls so a navigation that starts right after `awaitNavigations` returns loops
 * cleanly back into `awaitNavigations`.
 */
export const navigationPending = <A = never>(
  page: Model.PageEntry,
  frame: Target.NavigableId
): Effect.Effect<Option.Option<A>> =>
  page.state.changes.pipe(
    Stream.filter((state) => pendingNavigation(state, page.id, frame) !== undefined),
    Stream.runHead,
    Effect.flatMap(Option.match({
      onNone: () => Effect.never,
      onSome: () => Effect.succeed(Option.none<A>())
    }))
  )

/**
 * Waits until no cross-document navigation is pending in `frame` or any of its ancestors (including the page's main
 * frame), within `at`. Returns immediately without allocating a stream when none is pending. Fails with
 * `PromptBlocking` when an undecided dialog opens, `TargetGone` if the page closes, or `Deadline` naming the
 * pending navigation when `at` passes first. If a child frame detaches while waiting, returns normally so the
 * caller handles `Missing` or `FrameDetached`.
 */
export const awaitNavigations = (
  page: Model.PageEntry,
  frame: Target.NavigableId,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant
): Effect.Effect<void, SendFailure> =>
  Effect.suspend(() => {
    const initial = page.state.getUnsafe()
    const first = initial.navigating.length === 0 ? undefined : pendingNavigation(initial, page.id, frame)
    if (first === undefined) {
      Operation.clearPendingNavigation()
      return Effect.void
    }
    let latest: Model.PendingNavigation = first
    return Effect.gen(function*() {
      if (initial.status._tag === "Closed") {
        return yield* Effect.fail(gone({ _tag: "Page", id: page.id }, initial.status.reason, id))
      }
      if (initial.status._tag === "Open" && Option.isSome(initial.status.undecided)) {
        return yield* Effect.fail<SendFailure>({
          _tag: "Reason",
          reason: promptBlocking(initial.status.undecided.value, false)
        })
      }
      const preset = yield* Diagnostics.CurrentPreset
      const currentRecord = yield* Operation.current
      const hintNow = () =>
        pendingNavigationHint(page, pendingNavigation(page.state.getUnsafe(), page.id, frame) ?? latest, preset)
      if ((yield* BrowserClock.left(at)) <= 0) {
        const hint = hintNow()
        if (Option.isSome(currentRecord)) currentRecord.value.notePendingNavigation(hint)
        return yield* Effect.fail<SendFailure>({ _tag: "Deadline", hint, pendingNavigation: true })
      }
      const wait = page.state.changes.pipe(
        Stream.filter((state) => {
          if (state.status._tag === "Closed") return true
          if (frame !== page.id && !state.frames.some((each) => each.id === frame)) return true
          const pending = pendingNavigation(state, page.id, frame)
          if (pending !== undefined) {
            latest = pending
            return false
          }
          return true
        }),
        Stream.runHead
      )
      const outcome = yield* Effect.raceFirst(
        wait.pipe(BrowserClock.until(at)),
        promptBlocked(page)
      ).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (Option.isSome(currentRecord) && currentRecord.value.left() <= 0) {
              currentRecord.value.notePendingNavigation(hintNow())
            }
          })
        )
      )
      if (Option.isNone(outcome)) {
        const hint = hintNow()
        if (Option.isSome(currentRecord)) currentRecord.value.notePendingNavigation(hint)
        return yield* Effect.fail<SendFailure>({
          _tag: "Deadline",
          hint,
          pendingNavigation: true
        })
      }
      if (Option.isSome(currentRecord)) currentRecord.value.notePendingNavigation(undefined)
      if (Option.isSome(outcome.value) && outcome.value.value.status._tag === "Closed") {
        return yield* Effect.fail(gone({ _tag: "Page", id: page.id }, outcome.value.value.status.reason, id))
      }
    })
  })

/** A document, or its realm, that the browser answered is gone. */
export interface ReportedGone {
  readonly document: Target.DocumentId
  readonly target: Target.Description
}

/**
 * A followed step's answer that its loop goes again, with what the browser reported gone where that is why. It
 * travels with the answer it came from, so a call that lost its race, or a cleanup, can't make the loop wait.
 */
export class Again {
  readonly _tag = "Again"
  readonly gone: ReportedGone | undefined
  constructor(gone?: ReportedGone | undefined) {
    this.gone = gone
  }
}

/** What an adapter's failure says is gone, of a call about `document`. */
export const reportedGone = (
  document: Target.DocumentId,
  error: Adapter.AdapterError | Deadline.Timeout
): ReportedGone | undefined =>
  !Deadline.isTimeout(error) && error.reason._tag === "Gone" ? { document, target: error.reason.target } : undefined

const replacedHint = "The browser reported the document gone, and nothing replaced it"

/**
 * For a loop that follows a page to its next document. A browser can answer that a document is gone before the model
 * hears of what replaced it, or where nothing does, so going again at once would only ask the same thing. Each call
 * of the result begins a round, before its first call to the browser, and returns what the loop runs to go again,
 * given what was reported gone. It returns once going again can
 * differ: at once where nothing was reported gone, or a realm was reported for the first time, as a cached one may be
 * old; else once, since the round began, the document stopped being its frame's, the page closed, a navigation
 * started or ended, or a window realm of the document came or went. It waits until `at`, and a dialog nothing will
 * decide fails it.
 */
export const followDocuments = (
  runtime: Runtime,
  page: Model.PageEntry,
  at: MonotonicInstant.MonotonicInstant
) => {
  const realms = new Set<Target.RealmId>()
  return () => {
    const { navigating } = page.state.getUnsafe()
    const stamp = runtime.model.realmStamp()
    return (gone: ReportedGone | undefined): Effect.Effect<void, SendFailure> =>
      Effect.suspend(() => {
        if (gone === undefined) return Effect.void
        const { document, target } = gone
        if (target._tag === "Realm" && !realms.has(target.id)) {
          realms.add(target.id)
          return Effect.void
        }
        const entry = runtime.model.document(document)
        if (Option.isNone(entry)) return Effect.void
        const { navigable } = entry.value
        const moved = (state: Model.PageState) =>
          state.status._tag !== "Open" || state.navigating !== navigating ||
          (navigable === page.id
            ? state.status.document.id !== document
            : !state.frames.some((frame) =>
              frame.id === navigable && Option.getOrUndefined(frame.document) === document
            ))
        const changed = Effect.raceFirst(
          page.state.changes.pipe(Stream.filter(moved), Stream.runHead),
          entry.value.state.changes.pipe(Stream.filter((state) => state.realms > stamp), Stream.runHead)
        )
        return Effect.flatMap(Operation.current, (record) => {
          const note = () => {
            if (Option.isSome(record)) record.value.noteUnanswered(Option.some(replacedHint))
          }
          return Effect.raceFirst(changed.pipe(BrowserClock.until(at)), promptBlocked(page)).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                if (Option.isSome(record) && record.value.left() <= 0) note()
              })
            ),
            Effect.flatMap((woke) => {
              if (Option.isSome(woke)) return Effect.void
              note()
              return Effect.fail<SendFailure>({ _tag: "Deadline", hint: replacedHint })
            })
          )
        })
      })
  }
}

/** A page's open state, waiting while it is still opening; a closed page is gone. */
export const openState = (page: Model.PageEntry, id: Diagnostics.OperationId) => {
  const opened = page.state.changes.pipe(
    Stream.filter((state) => state.status._tag !== "Opening" || state.failed !== undefined),
    Stream.runHead,
    Effect.flatMap((state): Effect.Effect<Extract<Model.PageStatus, { _tag: "Open" }>, SendFailure> => {
      if (Option.isNone(state)) {
        return Effect.fail(gone({ _tag: "Page", id: page.id }, new Target.Vanished({}), id))
      }
      const value = state.value.status
      if (value._tag === "Opening") {
        return Effect.fail<SendFailure>({
          _tag: "Reason",
          reason: new Reason.BackendFailure({
            kind: "Rejected",
            method: "page initialization",
            hint: `The page failed to initialize: ${state.value.failed}`
          })
        })
      }
      return value._tag === "Open"
        ? Effect.succeed(value)
        : Effect.fail(
          gone(
            { _tag: "Page", id: page.id },
            value._tag === "Closed" ? value.reason : new Target.Vanished({}),
            id
          )
        )
    })
  )
  return Effect.suspend(() =>
    page.running && page.state.getUnsafe().status._tag === "Opening" ? SetupWait.awaitingAttached(opened) : opened
  )
}

const string = (value: string): Adapter.LocalValue => ({ _tag: "Value", value: { type: "string", value } })
const number = (value: number): Adapter.LocalValue => ({ _tag: "Value", value: { type: "number", value } })
const boolean = (value: boolean): Adapter.LocalValue => ({ _tag: "Value", value: { type: "boolean", value } })

const call = (
  runtime: Runtime,
  realm: Target.RealmId,
  functionDeclaration: string,
  args: ReadonlyArray<Adapter.LocalValue>,
  releaseResult?: boolean,
  userActivation = false,
  awaitPromise = true
) =>
  runtime.model.adapter.evaluate(realm, {
    functionDeclaration,
    arguments: args,
    awaitPromise,
    result: "value",
    ...(releaseResult === true ? { releaseResult: true } : {}),
    userActivation
  })

/** The most documents whose engine's realm is remembered at once; a document forgotten installs it again, once. */
const maxEngineRealms = 1000

/** The realm of each document's engine world, the engine installed in it once, however many ask at once. */
export type EngineRealms = Cache.Cache<Target.DocumentId, Target.RealmId, Adapter.AdapterError | Deadline.Timeout>

/**
 * The runtime's memo of where the engine is installed, a `Cache`, so concurrent requests to one document share one
 * install. The install runs apart from the operation that asked first, so another's deadline isn't the first's,
 * and each caller waits for it until its own (`engineRealm`). A failed install isn't kept: the next request tries
 * again. An entry that goes stale, its realm gone or its engine missing, is invalidated by the request that finds
 * it so, which installs again.
 */
export const makeEngineRealms = (model: Model.Model): Effect.Effect<EngineRealms> =>
  Cache.makeWith(
    Effect.fnUntraced(function*(document: Target.DocumentId) {
      const realm = yield* model.adapter.realm(document, yield* engineWorld({ model }))
      const installed = yield* model.adapter.evaluate(realm, {
        functionDeclaration: Engine.install,
        arguments: Engine.installArguments(model.adapter.info),
        awaitPromise: false,
        result: "value",
        userActivation: false
      })
      if (installed._tag === "Exception") {
        return yield* Effect.die(new Error(`The engine didn't install: ${installed.text}`))
      }
      return realm
    }, Operation.detached),
    { capacity: maxEngineRealms, timeToLive: (exit) => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero }
  )

/** The realm of a document's engine, with the engine installed, waited for until the operation's deadline. */
const engineRealm = (runtime: Runtime, document: Target.DocumentId) =>
  Effect.flatMap(Operation.current, (record) => {
    const installed = Cache.get(runtime.engineRealms, document)
    return Option.isNone(record)
      ? installed
      : record.value.bound(installed, () => Option.some("The engine wasn't installed in the page before the deadline"))
  })

/** One iframe on the way to a frame's document. */
export interface Hop {
  /** The document the iframe is in. */
  readonly document: Target.DocumentId
  /** The iframe's steps in that document. */
  readonly steps: ReadonlyArray<Engine.Step>
  /** The frame the iframe holds. */
  readonly frame: Target.NavigableId
  /**
   * The iframe's identity in the engine, with the frame it holds, as the hop's lookup answered it. A hop names its
   * iframe by steps, which may find another iframe once the document changes, as when a sibling before it is
   * removed: the engine's answers for the steps say whether the iframe they find still has this identity.
   */
  readonly identity: string
  /** How the iframe shows the frame's document, in the document it is in, as its lookup answered. */
  readonly shown: Engine.FrameShown
  /**
   * Why the document the iframe is in makes it inert, as its lookup answered, or `null` when it doesn't, or the
   * lookup wasn't for an action that checks inertness.
   */
  readonly inert: Engine.NotReady | null
}

/** Why the outermost inert iframe on the way is inert, or `null` when none is. */
export const hopsInert = (hops: ReadonlyArray<Hop>): Engine.NotReady | null =>
  hops.find((hop) => hop.inert !== null)?.inert ?? null

/** An answer with the iframe's reason in place of the engine's for an inert iframe, which names nothing. */
const withFrameInert = <R extends Engine.Response>(response: R, reason: Engine.NotReady | null): R => {
  if (reason === null || response._tag !== "NotReady") return response
  const named = (each: Engine.NotReady) => each._tag === "Inert" && each.by === "" ? reason : each
  return { ...response, reason: named(response.reason), history: response.history.map(named) }
}

/**
 * How the iframes on the way show the document they lead to: boxless when one has no layout box, otherwise hidden
 * when one isn't rendered, rendered when one is transparent, and nothing to say for a page's own document. And
 * whether one of them is inert.
 */
const frameShown = (
  hops: ReadonlyArray<Hop> | undefined
): { readonly frameShown?: Engine.FrameShown; readonly frameInert?: true } =>
  hops === undefined || hops.length === 0 ? {} : {
    frameShown: hops.some((hop) => hop.shown === "boxless")
      ? "boxless"
      : hops.some((hop) => hop.shown === "hidden")
      ? "hidden"
      : hops.some((hop) => hop.shown === "rendered")
      ? "rendered"
      : "visible",
    ...(hopsInert(hops) === null ? {} : { frameInert: true })
  }

/**
 * How the iframes on the way show the document of the hop at `index`, the one its iframe is in: those of the hops
 * before it, so a request into that document carries its own reading.
 */
export const shownAt = (
  hops: ReadonlyArray<Hop>,
  index: number
): { readonly frameShown?: Engine.FrameShown } => frameShown(hops.slice(0, index))

/**
 * Where a request went: its document, and the iframes entered on the way, outermost first. For a lookup that
 * returns node bindings, `document` is the bindings' document, which differs from the one first routed to when a
 * frame commits mid-lookup.
 */
export interface Routed {
  readonly document: Target.DocumentId
  readonly hops: ReadonlyArray<Hop>
}

/**
 * A locator's steps split at each frame boundary: each iframe's steps, outermost first, then the rest. A part a
 * search across frames resolves begins with its `AnyFrame` step, except the rest, which goes without it and is
 * `searched`.
 */
export const split = (steps: ReadonlyArray<Engine.Step>) => {
  const frames: Array<ReadonlyArray<Engine.Step>> = []
  let current: Array<Engine.Step> = []
  for (const step of steps) {
    if (step._tag === "Frame") {
      frames.push(current)
      current = []
    } else {
      current.push(step)
    }
  }
  const searched = current[0]?._tag === "AnyFrame"
  return { frames, last: searched ? current.slice(1) : current, searched }
}

/** A request's steps; none for a request about the document itself. */
const stepsOf = (request: Engine.Request): ReadonlyArray<Engine.Step> =>
  "steps" in request && request.steps !== null ? request.steps : []

/**
 * A ref resolved in another document than the one that gave it: stale, since a ref never
 * rebinds. Its node and the engine's table are the engine's to check.
 */
const replaced = (document: Target.DocumentId, steps: ReadonlyArray<Engine.Step>): Option.Option<Engine.Response> => {
  const first = steps[0]
  return first !== undefined && first._tag === "Ref" && first.document !== document
    ? Option.some({ _tag: "StaleRef", why: "Replaced" })
    : Option.none()
}

/** Steps no element matches: what a request in a frame that isn't there yet resolves. */
const nothing: ReadonlyArray<Engine.Step> = [{ _tag: "Css", selector: ":not(*)" }]

/** A round in a frame that isn't there yet ends soon, so the next one looks for the frame again. */
const missingCap = 100

/** The request with its steps in the document it goes to; one with no steps goes as it is. */
const retarget = <R extends Engine.Request | Engine.CooperativeRequest>(
  request: R,
  steps: ReadonlyArray<Engine.Step>,
  missing: boolean
): R => {
  if (!("steps" in request) || request.steps === null) return request
  const at = missing ? nothing : steps
  switch (request.op) {
    case "act":
    case "expect":
    case "change":
      return { ...request, steps: at, cap: missing ? Math.min(request.cap, missingCap) : request.cap }
    default:
      return { ...request, steps: at }
  }
}

const isMoved = (error: Adapter.AdapterError | Deadline.Timeout) =>
  !Deadline.isTimeout(error) && error.reason._tag === "Gone" &&
  (error.reason.target._tag === "Document" || error.reason.target._tag === "Realm")

/** An adapter's failure, as a request's: a call the browser didn't answer before the deadline is `Deadline`. */
export const fromAdapter = (
  error: Adapter.AdapterError | Deadline.Timeout,
  id: Diagnostics.OperationId,
  backend: string
): SendFailure => {
  const mapped = Operation.fromAdapter(error, id, backend)
  return mapped._tag === "Timeout" ? { _tag: "Deadline" } : mapped
}

/** The title response uses the same decoder and exception handling as engine reads. */
const titleRead = "function() { return JSON.stringify({ _tag: \"Title\", title: document.title }); }"

/**
 * A document's prepared realm and a call to it; `None` when the document or its realm went, or the realm
 * lost its engine, so the caller goes again.
 */
const callInDocument = Effect.fnUntraced(function*(
  runtime: Runtime,
  document: Target.DocumentId,
  functionDeclaration: string,
  request: string | Effect.Effect<string> | undefined,
  id: Diagnostics.OperationId,
  releaseResult?: boolean,
  replay = true,
  prepareRealm: Effect.Effect<Target.RealmId, Adapter.AdapterError | Deadline.Timeout> = engineRealm(runtime, document),
  // Called when the realm or document was gone, so `None` is not the engine's own `missing`
  onGone?: (gone: ReportedGone) => void,
  // Whether this call applies an action's input, which a trace captures the action phase of just before it is sent
  input = false,
  // Whether the call runs as a user gesture, as an action's round that moves the focus does
  userActivation = false,
  // Whether the adapter should await a returned promise; false for strictly synchronous internal entry points
  awaitPromise = true,
  // The channel passed after the request, which the guard an action's round arms reports on (`Adapter.guardReports`)
  channel?: string
) {
  let sent = false
  const passed = (encoded: string): ReadonlyArray<Adapter.LocalValue> =>
    channel === undefined ? [string(encoded)] : [string(encoded), { _tag: "Channel", name: channel }]
  return yield* prepareRealm.pipe(
    Effect.flatMap((realm) =>
      Effect.flatMap(
        request === undefined || typeof request === "string" ? Effect.succeed(request) : request,
        Effect.fnUntraced(function*(encoded: string | undefined) {
          // Realm lookup and installation cannot apply this round. Its own evaluation may do so once started.
          if (input) yield* Operation.applyingInput
          if (!replay) {
            const record = yield* Operation.current
            if (Option.isSome(record)) yield* Operation.sending(record.value)
          }
          sent = true
          return yield* encoded === undefined
            ? call(runtime, realm, functionDeclaration, [], releaseResult, userActivation, awaitPromise)
            : call(runtime, realm, functionDeclaration, passed(encoded), releaseResult, userActivation, awaitPromise)
        })
      )
    ),
    Effect.map(Option.some),
    Effect.catch((error: Adapter.AdapterError | Deadline.Timeout) => {
      if (isMoved(error)) {
        onGone?.(reportedGone(document, error)!)
        const unsent = !Deadline.isTimeout(error) && error.unsent === true
        return Cache.invalidate(runtime.engineRealms, document).pipe(
          Effect.andThen(
            replay || !sent || unsent
              ? !replay && sent && unsent
                ? Effect.flatMap(Operation.current, (record) => {
                  if (Option.isSome(record)) record.value.markNotSent()
                  return Effect.succeed(Option.none<Adapter.RemoteResult>())
                })
                : Effect.succeed(Option.none<Adapter.RemoteResult>())
              : Effect.fail(fromAdapter(error, id, runtime.backend))
          )
        )
      }
      return Effect.fail(fromAdapter(error, id, runtime.backend))
    }),
    Effect.flatMap(Option.match({
      onNone: () => Effect.succeed(Option.none<Adapter.RemoteValue>()),
      onSome: (result): Effect.Effect<Option.Option<Adapter.RemoteValue>> => {
        if (result._tag === "Exception") return Effect.die(new Error(`The engine threw: ${result.text}`))
        if (result.value.type === "string" && result.value.value === Engine.missing) {
          // A realm that lost its engine, as a reused realm can: install again
          return Effect.flatMap(Operation.current, (record) => {
            // The engine answered before running the request, so this round applied nothing.
            if (!replay && Option.isSome(record)) record.value.markNotSent()
            return Effect.as(Cache.invalidate(runtime.engineRealms, document), Option.none())
          })
        }
        return Effect.succeed(Option.some(result.value))
      }
    }))
  )
})

/**
 * The engine's answer, decoded. One that isn't an answer the engine gives fails as `IncompatibleResponse`: where
 * the engine shares the page's world (stock WebKit), a page's script can call back in its place.
 */
const decode = (text: string): Effect.Effect<Engine.Response, SendFailure> =>
  Engine.decodeResponse(text).pipe(
    Effect.mapError((error): SendFailure => ({
      _tag: "Reason",
      reason: new Reason.BackendFailure({
        kind: "IncompatibleResponse",
        method: "engine",
        hint:
          `The query engine's answer isn't one it gives, so a page script may have answered in its place: ${error.message}`,
        cause: error
      })
    }))
  )

/**
 * Reads `document`'s title once, apart from page routing: `titleRead` in the utility world where the backend makes
 * worlds (no engine install), or through the engine where the backend shares the page's world (retrying once if a
 * stale realm lost its engine), raced with an undecided dialog on `page`. Returns `None` when `document` or its
 * realm has gone.
 */
export const readTitle = (
  runtime: Runtime,
  page: Model.PageEntry,
  document: Target.DocumentId,
  id: Diagnostics.OperationId
): Effect.Effect<Option.Option<string>, SendFailure> =>
  Effect.raceFirst(
    Effect.gen(function*() {
      const direct = !(yield* makesNoWorlds(runtime))
      let result: Option.Option<Adapter.RemoteValue>
      if (direct) {
        result = yield* callInDocument(
          runtime,
          document,
          titleRead,
          undefined,
          id,
          undefined,
          true,
          runtime.model.adapter.realm(document, utilityWorld),
          undefined,
          false,
          false,
          false
        )
      } else {
        const request = JSON.stringify({ op: "title" })
        let gone = false
        const ask = () =>
          callInDocument(
            runtime,
            document,
            Engine.run,
            request,
            id,
            undefined,
            true,
            engineRealm(runtime, document),
            () => {
              gone = true
            }
          )
        result = yield* ask()
        if (Option.isNone(result) && !gone) result = yield* ask()
      }
      if (Option.isNone(result) || result.value.type !== "string") return Option.none<string>()
      const decoded = yield* decode(result.value.value)
      return decoded._tag === "Title" ? Option.some(decoded.title) : Option.none<string>()
    }),
    promptBlocked(page)
  )

/** The one match in a document, by its node binding, or the engine's answer for why there is none. */
type Element =
  | {
    readonly _tag: "Found"
    readonly node: Adapter.NodeBinding
    /** Asked for, the iframe's identity with the frame it holds; `null` when it holds none. */
    readonly identity?: string | null
    /** Asked for with the identity, how the iframe shows the document it holds, in its own document. */
    readonly shown?: Engine.FrameShown
    /** Asked for with `inert`, why that document makes the iframe inert, or `null`. */
    readonly inert?: Engine.NotReady | null
  }
  | { readonly _tag: "Response"; readonly response: Engine.Response }

const isFrameShown = (value: unknown): value is Engine.FrameShown =>
  value === "visible" || value === "rendered" || value === "hidden" || value === "boxless"

export const elementIn = (
  runtime: Runtime,
  document: Target.DocumentId,
  steps: ReadonlyArray<Engine.Step>,
  frame: {
    readonly scroll: boolean
    readonly validationSteps?: ReadonlyArray<Engine.Step>
    /** Answer the iframe with its identity, as a frame hop keeps it. */
    readonly identify?: boolean
    /** With `identify`: answer why this document makes the iframe inert too. */
    readonly inert?: boolean
    /** In place of `steps`: the element showing a document at this point of a guarded action's target. */
    readonly at?: { readonly x: number; readonly y: number }
  } | null,
  id: Diagnostics.OperationId,
  /** The iframes entered on the way to `document`, whose visibility its lookup judges by. */
  hops: ReadonlyArray<Hop> | undefined,
  /** Answer the control the element stands for, as a form action acts on: a label's control. */
  control = false,
  onGone?: (gone: ReportedGone) => void
): Effect.Effect<Option.Option<Element>, SendFailure> =>
  callInDocument(
    runtime,
    document,
    Engine.element,
    JSON.stringify({
      steps,
      frame: frame !== null,
      scroll: frame?.scroll ?? false,
      ...(frame?.validationSteps === undefined ? {} : { validationSteps: frame.validationSteps }),
      ...(frame?.identify === true ? { identify: true } : {}),
      ...(frame?.inert === true ? { inert: true } : {}),
      ...(frame?.at === undefined ? {} : { at: frame.at }),
      ...frameShown(hops),
      ...(control ? { control: true } : {})
    }),
    id,
    frame?.identify === true ? true : undefined,
    true,
    engineRealm(runtime, document),
    onGone,
    false,
    false,
    false
  ).pipe(
    Effect.flatMap(Option.match({
      onNone: () => Effect.succeedNone,
      onSome: (value) => {
        if (value.type === "node" && value.node !== undefined) {
          return Effect.succeed(Option.some<Element>({ _tag: "Found", node: value.node }))
        }
        if (value.type === "array" && (value.value?.length === 3 || value.value?.length === 4)) {
          const [node, identity, shown, inert] = value.value
          if (
            node!.type === "node" && node!.node !== undefined &&
            (identity!.type === "string" || identity!.type === "null") &&
            shown!.type === "string" && isFrameShown(shown!.value)
          ) {
            const found: Element = {
              _tag: "Found",
              node: node!.node,
              identity: identity!.type === "string" ? identity!.value : null,
              shown: shown!.value
            }
            if (inert?.type !== "string") return Effect.succeed(Option.some<Element>(found))
            return Effect.map(
              decodeInert(inert.value),
              (reading) => Option.some<Element>({ ...found, inert: reading })
            )
          }
        }
        if (value.type === "string") {
          return Effect.map(
            decode(value.value),
            (response) => Option.some<Element>({ _tag: "Response", response })
          )
        }
        return Effect.die(new Error("The engine's element came back without a node binding"))
      }
    }))
  )

/**
 * The frames that a gesture at `point` of `document`, the frame `parent`'s, is meant for: the one the element there
 * shows. Where the element shows a document but the backend can't say which frame holds it, every child frame of
 * `parent`. The frames nested in these are meant for it too, which the caller adds.
 *
 * The lookup runs in a fiber of its own, so the caller can stop waiting while it is out: it releases the node it
 * read, whenever the read answers, and no one waits for the release.
 */
export const framesShownAt = (
  runtime: Runtime,
  page: Model.PageEntry,
  document: Target.DocumentId,
  parent: Target.NavigableId,
  point: { readonly x: number; readonly y: number },
  id: Diagnostics.OperationId
): Effect.Effect<ReadonlyArray<Target.NavigableId>, SendFailure> => {
  const children = () =>
    page.state.getUnsafe().frames.filter((frame) => frame.parent === parent).map((frame) => frame.id)
  const lookup = Effect.gen(function*() {
    const found = yield* elementIn(runtime, document, [], { scroll: false, identify: true, at: point }, id, undefined)
    if (Option.isNone(found) || found.value._tag !== "Found") return []
    const { identity, node } = found.value
    const unnamed = identity === "object" || identity === "embed"
    return yield* runtime.model.adapter.contentFrame(node).pipe(
      Effect.map(Option.match({
        onNone: () => unnamed ? children() : [],
        onSome: (frame) => [frame]
      })),
      Effect.catch((error) =>
        isMoved(error)
          ? Effect.succeed([])
          : !Deadline.isTimeout(error) && error.reason._tag === "Unsupported"
          ? Effect.succeed(children())
          : Effect.fail(fromAdapter(error, id, runtime.backend))
      ),
      Effect.ensuring(
        Operation.detached(runtime.model.adapter.releaseNodes([node])).pipe(
          Effect.ignore,
          Effect.forkIn(runtime.model.scope, { startImmediately: true })
        )
      )
    )
  })
  return Effect.flatMap(Effect.forkIn(lookup, runtime.model.scope, { startImmediately: true }), Fiber.join)
}

/** Sends `request` to the engine in `document`: `None` when its realm has gone. */
const askIn = (
  runtime: Runtime,
  document: Target.DocumentId,
  request: Engine.Request,
  id: Diagnostics.OperationId
): Effect.Effect<Option.Option<Engine.Response>, SendFailure> =>
  callInDocument(runtime, document, Engine.run, JSON.stringify(request), id).pipe(
    Effect.flatMap((value) =>
      Option.isSome(value) && value.value.type === "string"
        ? Effect.asSome(decode(value.value.value))
        : Effect.succeedNone
    )
  )

/** Why an iframe is inert, as the engine's lookup of it wrote it. */
const decodeInert = (text: string): Effect.Effect<Engine.NotReady, SendFailure> =>
  Engine.decodeNotReady(text).pipe(
    Effect.mapError((error): SendFailure => ({
      _tag: "Reason",
      reason: new Reason.BackendFailure({
        kind: "IncompatibleResponse",
        method: "engine",
        hint:
          `The query engine's answer isn't one it gives, so a page script may have answered in its place: ${error.message}`,
        cause: error
      })
    }))
  )

/** Every iframe or frame element of a document's, in tree order, as the engine finds them. */
const frameElements: ReadonlyArray<Engine.Step> = [{ _tag: "Css", selector: "iframe, frame" }]

/**
 * The documents of the frames under `document`, at any depth, each with the iframes entered on the way to it. A
 * frame with no document yet, or one that goes while it's listed, has none, and isn't waited for.
 */
const descendants = (
  runtime: Runtime,
  page: Model.PageEntry,
  document: Target.DocumentId,
  id: Diagnostics.OperationId,
  hops: ReadonlyArray<Hop> = [],
  /** Read whether each iframe is inert, for an action that checks it. */
  inert = false,
  rootDepth = hops.length
): Effect.Effect<Array<{ readonly document: Target.DocumentId; readonly hops: ReadonlyArray<Hop> }>, SendFailure> =>
  Effect.gen(function*() {
    const currentFrame = hops.length > rootDepth ? hops.at(-1)?.frame : undefined
    const rawCounted = askIn(runtime, document, { op: "count", steps: frameElements, ...frameShown(hops) }, id)
    const counted = currentFrame === undefined
      ? yield* rawCounted
      : Option.flatten(
        yield* Effect.raceFirst(Effect.map(rawCounted, Option.some), navigationPending(page, currentFrame))
      )
    if (Option.isNone(counted) || counted.value._tag !== "Count") return []
    const found: Array<{ readonly document: Target.DocumentId; readonly hops: ReadonlyArray<Hop> }> = []
    for (let index = 0; index < counted.value.count; index++) {
      const steps: ReadonlyArray<Engine.Step> = [...frameElements, { _tag: "Nth", index }]
      const rawElement = elementIn(runtime, document, steps, { scroll: false, identify: true, inert }, id, hops)
      const element = currentFrame === undefined
        ? Option.some(yield* rawElement)
        : yield* Effect.raceFirst(Effect.map(rawElement, Option.some), navigationPending(page, currentFrame))
      if (Option.isNone(element)) return []
      if (Option.isNone(element.value) || element.value.value._tag !== "Found") continue
      const identity = element.value.value.identity
      const shown = element.value.value.shown
      if (identity === undefined || identity === null || shown === undefined) continue
      const rawFrame = runtime.model.adapter.contentFrame(element.value.value.node).pipe(
        Effect.catch((error) =>
          isMoved(error) ? Effect.succeedNone : Effect.fail(fromAdapter(error, id, runtime.backend))
        )
      )
      const frame = currentFrame === undefined
        ? Option.some(yield* rawFrame)
        : yield* Effect.raceFirst(Effect.map(rawFrame, Option.some), navigationPending(page, currentFrame))
      if (Option.isNone(frame)) return []
      if (Option.isNone(frame.value)) continue
      if (pendingNavigation(page.state.getUnsafe(), page.id, frame.value.value) !== undefined) continue
      const child = yield* runtime.model.documentOf(frame.value.value)
      if (Option.isNone(child)) continue
      const path = [
        ...hops,
        { document, steps, frame: frame.value.value, identity, shown, inert: element.value.value.inert ?? null }
      ]
      const nested = yield* Effect.raceFirst(
        Effect.map(descendants(runtime, page, child.value, id, path, inert, rootDepth), Option.some),
        navigationPending(page, frame.value.value)
      )
      if (Option.isNone(nested)) continue
      found.push({ document: child.value, hops: path }, ...nested.value)
    }
    return found
  })

/** Where a search across frames goes: the one document `steps` match in, none, or the engine's answer. */
type Search =
  | { readonly _tag: "One"; readonly document: Target.DocumentId; readonly hops: ReadonlyArray<Hop> }
  | { readonly _tag: "None" }
  | { readonly _tag: "Answer"; readonly response: Engine.Response }

/**
 * Tests `steps` in `document`, entered through `hops`, and in the document of each frame under it: they go on in the
 * one with matches, and more than one is a strictness failure, whichever loaded first. A frame with no document yet
 * or a pending cross-document navigation is skipped. Steps that begin with a snapshot's ref go to the ref's own
 * document, when it is one of these.
 */
const search = (
  runtime: Runtime,
  page: Model.PageEntry,
  document: Target.DocumentId,
  steps: ReadonlyArray<Engine.Step>,
  id: Diagnostics.OperationId,
  hops: ReadonlyArray<Hop>,
  inert: boolean
): Effect.Effect<Search, SendFailure> =>
  Effect.gen(function*() {
    const documents = [{ document, hops }, ...yield* descendants(runtime, page, document, id, hops, inert)]
    const enter = (each: (typeof documents)[number]): Search => ({ _tag: "One", ...each })
    const first = steps[0]
    if (first !== undefined && first._tag === "Ref") {
      const owner = documents.find((each) => each.document === first.document)
      return owner === undefined
        ? { _tag: "Answer", response: { _tag: "StaleRef", why: "Replaced" } }
        : enter(owner)
    }
    const matched: Array<{ readonly each: (typeof documents)[number]; readonly response: Engine.Response }> = []
    for (const each of documents) {
      const frame = each.hops.length > hops.length ? each.hops.at(-1)?.frame : undefined
      if (frame !== undefined && pendingNavigation(page.state.getUnsafe(), page.id, frame) !== undefined) continue
      const rawFound = askIn(runtime, each.document, { op: "candidates", steps, ...frameShown(each.hops) }, id)
      const found = frame === undefined
        ? yield* rawFound
        : Option.flatten(yield* Effect.raceFirst(Effect.map(rawFound, Option.some), navigationPending(page, frame)))
      if (Option.isNone(found)) continue
      if (found.value._tag !== "Strict") return { _tag: "Answer", response: found.value }
      if (found.value.count > 0) matched.push({ each, response: found.value })
    }
    if (matched.length === 0) return { _tag: "None" }
    if (matched.length === 1) return enter(matched[0]!.each)
    const answers = matched.map((match) => match.response as Extract<Engine.Response, { _tag: "Strict" }>)
    return {
      _tag: "Answer",
      response: {
        _tag: "Strict",
        count: answers.reduce((total, each) => total + each.count, 0),
        visible: answers.reduce((total, each) => total + each.visible, 0),
        frames: answers.length,
        // A sample, as in one document: the first ten, in frame order
        candidates: answers.flatMap((each) => each.candidates).slice(0, 10)
      }
    }
  })

/** Where a locator's frames lead now: the document of its last frame, or why it can't be reached yet. */
type Route =
  | { readonly _tag: "Entered"; readonly routed: Routed }
  /** A frame on the way isn't there: its iframe doesn't match, holds no frame yet, or has no document yet. */
  | { readonly _tag: "Missing"; readonly routed: Routed }
  /** The engine's answer for an iframe that isn't one match, or isn't an iframe. */
  | { readonly _tag: "Answer"; readonly routed: Routed; readonly response: Engine.Response }

const route = (
  runtime: Runtime,
  page: Model.PageEntry,
  top: Target.DocumentId,
  frames: ReadonlyArray<ReadonlyArray<Engine.Step>>,
  scroll: boolean,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  validationSteps: ReadonlyArray<Engine.Step>,
  waitForNavigation = true,
  /** Read whether each iframe on the way is inert, for an action that checks it. */
  inert = false
): Effect.Effect<Route | Navigating | Again, SendFailure> =>
  Effect.gen(function*() {
    let document = top
    const hops: Array<Hop> = []
    const { last, searched } = split(validationSteps)
    const parts = [...frames, ...(searched ? [[{ _tag: "AnyFrame" } as const, ...last]] : [])]
    const navigatingNow = (frame: Target.NavigableId) =>
      !waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, frame) !== undefined
    for (const [index, part] of parts.entries()) {
      let steps = part
      const currentFrame = hops.at(-1)?.frame ?? page.id
      if (part[0]?._tag === "AnyFrame") {
        steps = part.slice(1)
        if (navigatingNow(currentFrame)) return { _tag: "Navigating", frame: currentFrame }
        const found = yield* Effect.raceFirst(
          Effect.map(
            search(runtime, page, document, steps, id, [...hops], inert),
            (value) => ({ _tag: "Found" as const, value })
          ),
          Effect.as(navigationPending(page, currentFrame), { _tag: "Navigating" as const })
        )
        if (found._tag === "Navigating") {
          return waitForNavigation
            ? new Again()
            : { _tag: "Navigating", frame: currentFrame }
        }
        if (navigatingNow(currentFrame)) return { _tag: "Navigating", frame: currentFrame }
        if (found.value._tag !== "One") {
          const routed = { document, hops }
          return found.value._tag === "None"
            ? { _tag: "Missing", routed }
            : { _tag: "Answer", routed, response: found.value.response }
        }
        // The search's hops begin with those entered already
        hops.splice(0, hops.length, ...found.value.hops)
        document = found.value.document
        const enteredFrame = hops.at(-1)?.frame ?? page.id
        if (navigatingNow(enteredFrame)) return { _tag: "Navigating", frame: enteredFrame }
      }
      if (index === frames.length) break
      const frameHere = hops.at(-1)?.frame ?? page.id
      const stale = replaced(document, steps)
      if (Option.isSome(stale)) {
        return { _tag: "Answer", routed: { document, hops }, response: stale.value }
      }
      if (navigatingNow(frameHere)) return { _tag: "Navigating", frame: frameHere }
      let elementGone: ReportedGone | undefined
      const found = yield* Effect.raceFirst(
        Effect.map(
          elementIn(
            runtime,
            document,
            steps,
            {
              scroll,
              identify: true,
              inert,
              ...(hops.length === 0 ? { validationSteps } : {})
            },
            id,
            hops,
            false,
            (gone) => elementGone = gone
          ),
          (value) => ({ _tag: "Element" as const, value, gone: elementGone })
        ),
        Effect.as(navigationPending(page, frameHere), { _tag: "Navigating" as const })
      )
      if (found._tag === "Navigating") {
        return waitForNavigation ? new Again() : { _tag: "Navigating", frame: frameHere }
      }
      if (navigatingNow(frameHere)) return { _tag: "Navigating", frame: frameHere }
      if (Option.isNone(found.value)) {
        return new Again(found.gone)
      }
      const routed = { document, hops }
      const element = found.value.value
      if (element._tag === "Response") {
        const response = element.response
        return response._tag === "NoMatch" ? { _tag: "Missing", routed } : { _tag: "Answer", routed, response }
      }
      const frame = yield* Effect.raceFirst(
        runtime.model.adapter.contentFrame(element.node).pipe(
          Effect.map((value) => ({ _tag: "Frame" as const, value })),
          Effect.catch((error) =>
            isMoved(error)
              ? Effect.succeed(new Again(reportedGone(document, error)))
              : Effect.fail(fromAdapter(error, id, runtime.backend))
          )
        ),
        Effect.as(navigationPending(page, frameHere), { _tag: "Navigating" as const })
      )
      if (frame._tag === "Navigating") {
        return waitForNavigation ? new Again() : { _tag: "Navigating", frame: frameHere }
      }
      if (navigatingNow(frameHere)) return { _tag: "Navigating", frame: frameHere }
      if (frame._tag === "Again") return frame
      if (Option.isNone(frame.value)) return { _tag: "Missing", routed }
      const childFrame = frame.value.value
      if (waitForNavigation) {
        yield* awaitNavigations(page, childFrame, id, at)
      } else if (pendingNavigation(page.state.getUnsafe(), page.id, childFrame) !== undefined) {
        return { _tag: "Navigating", frame: childFrame }
      }
      const currentTop = page.state.getUnsafe()
      if (
        currentTop.status._tag !== "Open" ||
        currentTop.status.document.id !== top ||
        Option.isNone(runtime.model.document(document))
      ) {
        return !waitForNavigation && pendingNavigation(currentTop, page.id, childFrame) !== undefined
          ? { _tag: "Navigating", frame: childFrame }
          : new Again()
      }
      const next = yield* runtime.model.documentOf(childFrame)
      if (Option.isNone(next)) {
        return navigatingNow(childFrame)
          ? { _tag: "Navigating", frame: childFrame }
          : { _tag: "Missing", routed }
      }
      const identity = element.identity
      const shown = element.shown
      if (identity === undefined || identity === null || shown === undefined) {
        return { _tag: "Missing", routed }
      }
      hops.push({ document, steps, frame: childFrame, identity, shown, inert: element.inert ?? null })
      document = next.value
    }
    const targetFrame = hops.at(-1)?.frame ?? page.id
    if (navigatingNow(targetFrame)) return { _tag: "Navigating", frame: targetFrame }
    return { _tag: "Entered", routed: { document, hops } }
  })

/**
 * Goes where a locator's steps lead, again whenever a document on the way ends, until `at`: `answer` is given
 * the route and returns `Again` to go again. When `waitForNavigation` is `false`, returns `Navigating` immediately
 * instead of entering `awaitNavigations`.
 */
const routingOrNavigating = <A, E = never, R = never>(
  runtime: Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  scroll: boolean,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  answer: (
    route: Route,
    last: ReadonlyArray<Engine.Step>
  ) => Effect.Effect<A | Navigating | Again, SendFailure | E, R>,
  waitForNavigation: boolean,
  inert = false
): Effect.Effect<A | Navigating, SendFailure | E, R> =>
  Effect.gen(function*() {
    const { frames, last } = split(steps)
    const follow = followDocuments(runtime, page, at)
    while (true) {
      if (waitForNavigation) {
        yield* awaitNavigations(page, page.id, id, at)
      } else if (pendingNavigation(page.state.getUnsafe(), page.id, page.id) !== undefined) {
        return { _tag: "Navigating", frame: page.id } as const
      }
      if ((yield* BrowserClock.left(at)) <= 0) return yield* Effect.fail<SendFailure>({ _tag: "Deadline" })
      const open = yield* Effect.raceFirst(
        Effect.map(openState(page, id), (state) => ({ _tag: "Open" as const, state })),
        Effect.as(navigationPending(page, page.id), { _tag: "Navigating" as const })
      ).pipe(
        BrowserClock.until(at),
        Effect.flatMap(Option.match({
          onNone: () =>
            Effect.fail<SendFailure>({
              _tag: "Deadline",
              hint:
                "The page reported no document before the deadline; a page attached while a dialog is open reports none until the dialog closes"
            }),
          onSome: Effect.succeed
        }))
      )
      if (open._tag === "Navigating") {
        if (!waitForNavigation) return { _tag: "Navigating", frame: page.id } as const
        continue
      }
      if (!waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, page.id) !== undefined) {
        return { _tag: "Navigating", frame: page.id } as const
      }
      const again = follow()
      const routed = yield* route(
        runtime,
        page,
        open.state.document.id,
        frames,
        scroll,
        id,
        at,
        steps,
        waitForNavigation,
        inert
      )
      if (routed._tag === "Again") {
        yield* again(routed.gone)
        continue
      }
      if (routed._tag === "Navigating") return routed
      const answered = yield* answer(routed, last)
      if (!(answered instanceof Again)) return answered
      yield* again(answered.gone)
    }
  })

/**
 * Goes where a locator's steps lead, again whenever a document on the way ends, until `at`: `answer` is given
 * the route and returns `Again` to go again.
 */
const routing = <A, E = never, R = never>(
  runtime: Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  scroll: boolean,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  answer: (route: Route, last: ReadonlyArray<Engine.Step>) => Effect.Effect<A | Again, SendFailure | E, R>
): Effect.Effect<A, SendFailure | E, R> =>
  Effect.flatMap(
    routingOrNavigating(
      runtime,
      page,
      steps,
      scroll,
      id,
      at,
      (routed, last) =>
        Effect.map(
          answer(routed, last),
          (value) => value instanceof Again ? value : { _tag: "Value" as const, value }
        ),
      true
    ),
    (result) =>
      result._tag === "Value"
        ? Effect.succeed(result.value)
        : Effect.die(new Error("routing waited for navigation yet returned Navigating"))
  )

/**
 * The frame a frame locator's steps enter now: its iframe's frame, once the frame has a document; `Missing` when no
 * iframe matches, or it holds no frame or document yet, and the engine's answer for an iframe it can't enter.
 */
export const frameAt = (
  runtime: Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant
): Effect.Effect<
  | { readonly _tag: "Entered"; readonly frame: Target.NavigableId }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Answer"; readonly response: Engine.Response },
  SendFailure
> =>
  routing(runtime, page, steps, false, id, at, (route) => {
    const last = route.routed.hops.at(-1)
    return Effect.succeed(
      route._tag === "Answer"
        ? { _tag: "Answer" as const, response: route.response }
        : route._tag === "Entered" && last !== undefined
        ? { _tag: "Entered" as const, frame: last.frame }
        : { _tag: "Missing" as const }
    )
  })

/** What the engine answered, and where. */
export interface Answer {
  readonly response: Engine.Response
  readonly routed: Routed
  /** Each iframe's box on the way, outermost first, once a round that checks stability saw every one hold still. */
  readonly seen?: ReadonlyArray<FrameBox> | undefined
  /** For a capture's round: what its next goes on from, by hop. */
  readonly frameSamples?: FrameSamples | undefined
  /**
   * The token the round's readings of the iframes watch them under, for the reading that maps the point to collect.
   */
  readonly watch?: string | undefined
  /** Whether the response is an iframe's, in place of the element's `Ready`. */
  readonly frameMoved?: true
}

/** An iframe's box in the viewport of the document it is in, and which iframe it is (`Hop.identity`). */
export type FrameBox = {
  readonly identity: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

type FrameSamples = ReadonlyArray<Engine.StabilitySamples | undefined>

/** What earlier rounds saw of the iframes on the way. */
export interface FrameEvidence {
  readonly seen?: ReadonlyArray<FrameBox> | undefined
  readonly samples?: FrameSamples | undefined
}

type PlaneRead =
  | { readonly _tag: "Plane"; readonly document: Target.DocumentId; readonly data: Geometry.Data }
  | { readonly _tag: "Unsupported"; readonly why: string }
  | { readonly _tag: "Gone" }

/** The browser's plane of a hop's iframe; `undefined` when the steps find no iframe now. */
const readPlane = Effect.fnUntraced(
  function*(runtime: Runtime, routed: Routed, index: number, id: Diagnostics.OperationId) {
    const hop = routed.hops[index]
    if (hop === undefined) return undefined
    const found = yield* Effect.acquireRelease(
      elementIn(runtime, hop.document, hop.steps, { scroll: false }, id, routed.hops.slice(0, index)),
      (element) =>
        Option.isSome(element) && element.value._tag === "Found"
          ? Operation.detached(runtime.model.adapter.releaseNodes([element.value.node]))
          : Effect.void
    )
    if (Option.isNone(found) || found.value._tag !== "Found") return undefined
    return yield* runtime.model.adapter.geometry(found.value.node, "frame").pipe(
      Effect.map(({ data, document }): PlaneRead => ({ _tag: "Plane", document, data })),
      Effect.catch((error): Effect.Effect<PlaneRead, SendFailure> => {
        if (!Deadline.isTimeout(error) && error.reason._tag === "Unsupported") {
          return Effect.succeed({ _tag: "Unsupported", why: error.reason.hint })
        }
        if (!Deadline.isTimeout(error) && error.reason._tag === "Gone") return Effect.succeed({ _tag: "Gone" })
        return Effect.fail(fromAdapter(error, id, runtime.backend))
      })
    )
  },
  Effect.scoped
)

/**
 * Where an iframe on the way to a frame is, as `send` asks the document that holds it. An iframe that isn't simply
 * translated answers no `matrix`: its plane is then read from the browser, and the document asked again with it,
 * unless the iframe wasn't shown to hold still over rendering updates, which no plane changes.
 * Where the backend can't map through the iframe, `unmappable` says why.
 */
export const readFrame = Effect.fnUntraced(function*<E, R>(
  runtime: Runtime,
  routed: Routed,
  index: number,
  request: Extract<Engine.Request, { op: "frame" }>,
  id: Diagnostics.OperationId,
  send: (request: Extract<Engine.Request, { op: "frame" }>) => Effect.Effect<Option.Option<Engine.Response>, E, R>
) {
  const first = yield* send(request)
  const plain = { response: first, unmappable: undefined }
  if (
    Option.isNone(first) || first.value._tag !== "Frame" || first.value.matrix !== null || first.value.held !== true ||
    first.value.unrendered === true
  ) return plain
  const read = yield* readPlane(runtime, routed, index, id)
  if (read === undefined) return plain
  if (read._tag === "Gone") return { response: Option.none<Engine.Response>(), unmappable: undefined }
  if (read._tag === "Unsupported") {
    return {
      response: first,
      unmappable: { _tag: "UnmappableFrame" as const, backend: runtime.backend, why: read.why }
    }
  }
  let { matrix } = read.data
  // A browser may answer the plane in the coordinates of a document further out, the root of the renderer that
  // holds the iframe: the parent iframe's plane, in the same coordinates, is then taken out of it
  if (matrix !== null && read.document !== routed.hops[index]!.document) {
    const outer = yield* readPlane(runtime, routed, index - 1, id)
    if (
      outer === undefined || outer._tag !== "Plane" || outer.data.matrix === null || outer.document !== read.document
    ) return plain
    matrix = Matrix.compose(Matrix.invert(outer.data.matrix), matrix)
  }
  const { contentX, contentY, height, quads, width } = read.data
  if (matrix === null || quads.length === 0) return plain
  const second = yield* send({ ...request, plane: { matrix, width, height, contentX, contentY } })
  // The first answer may have scrolled the iframe into view, which the round goes again for
  return {
    response: Option.map(
      second,
      (response) =>
        response._tag === "Frame" && first.value._tag === "Frame" && first.value.scrolled
          ? { ...response, scrolled: true }
          : response
    ),
    unmappable: undefined
  }
}, Effect.scoped)

const prepareRound = Effect.fnUntraced(function*(
  runtime: Runtime,
  page: Model.PageEntry,
  request: Engine.Request | Engine.CooperativeRequest,
  route: Exclude<Route, { readonly _tag: "Answer" }>,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  waitForNavigation = true,
  /** The token to watch each iframe read here under (`watchToken`). */
  token?: string
) {
  const routed = route.routed
  let clip: Engine.Clip | undefined
  let frameOrigin: { readonly x: number; readonly y: number } | undefined
  // A frame that is scaled or turned has no pixel grid in common with the page
  let translated = true
  let read = false
  if (
    route._tag === "Entered" && request.op === "act" &&
    ((request.action._tag === "Point" && (request.action.position === null || request.checks.inViewport)) ||
      request.checks.receivesPointer)
  ) {
    const unavailable = (shown: Engine.FrameShown | undefined) =>
      shown === "boxless" || (request.checks.visible && shown === "hidden")
    // Nor is an inert iframe prepared: the round refuses there, so nothing is scrolled into view for it
    if (routed.hops.some((hop) => unavailable(hop.shown)) || hopsInert(routed.hops) !== null) {
      return { _tag: "Prepared", clip: undefined, frameOrigin: undefined, watch: undefined } as const
    }
    const targetFrame = routed.hops.at(-1)?.frame ?? page.id
    // Read each ancestor in its own document: this also works across origin and process boundaries.
    for (const [index, hop] of routed.hops.entries()) {
      if (!waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
        return { _tag: "Navigating", frame: targetFrame } as const
      }
      let hopGone: ReportedGone | undefined
      const answer = yield* Effect.raceFirst(
        Effect.map(
          readFrame(
            runtime,
            routed,
            index,
            {
              op: "frame",
              steps: hop.steps,
              scroll: request.checks.inViewport,
              visible: request.checks.visible,
              cap: request.cap,
              point: null,
              identity: hop.identity,
              inert: request.checks.notInert,
              ...(token === undefined ? {} : { watch: { token, frames: request.checks.stable } }),
              ...(clip === undefined ? {} : { clip }),
              ...shownAt(routed.hops, index)
            },
            id,
            (frameRequest) =>
              sendToDocument(runtime, page, hop.document, frameRequest, id, true, (gone) => hopGone = gone)
          ),
          ({ response, unmappable }) => ({ _tag: "Answer" as const, value: response, unmappable, gone: hopGone })
        ),
        Effect.as(navigationPending(page, targetFrame), { _tag: "Navigating" as const })
      )
      if (answer._tag === "Navigating") {
        return waitForNavigation ? new Again() : { _tag: "Navigating", frame: targetFrame } as const
      }
      if (Option.isNone(answer.value)) {
        return !waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined
          ? { _tag: "Navigating", frame: targetFrame } as const
          : new Again(answer.gone)
      }
      if (answer.value.value._tag === "NoMatch") {
        return {
          _tag: "Answer",
          answer: {
            routed,
            response: {
              _tag: "NotReady" as const,
              reason: { _tag: "NoMatch" as const },
              history: [{ _tag: "NoMatch" as const }],
              scrolled: false,
              checked: true
            }
          }
        } as const
      }
      if (answer.value.value._tag !== "Frame") {
        return { _tag: "Answer", answer: { response: answer.value.value, routed } } as const
      }
      // Steps that find another iframe than the route's would read another frame's geometry: route again
      if (answer.value.value.held !== true) return new Again()
      if (unavailable(answer.value.value.shown) || answer.value.value.inert !== undefined) return new Again()
      // Whether a scroller hides the iframe went unanswered: there is no geometry to read, and it didn't move
      if (answer.value.value.unrendered === true) {
        const hinted = rendersNone(request.checks.rendered, answer.value.value.blank, request.cap)
        return {
          _tag: "Answer",
          answer: { routed, response: frameNotReady(hinted ? { _tag: "NoRenderingOpportunity" } : undefined) }
        } as const
      }
      const { matrix, scrolled } = answer.value.value
      if (scrolled || matrix === null) {
        // Without a plane, the iframe moved while it was read, or can't be mapped yet
        const reason = scrolled
          ? { _tag: "OutsideViewport" as const }
          : answer.unmappable ?? { _tag: "NotStable" as const }
        return {
          _tag: "Answer",
          answer: {
            routed,
            response: { _tag: "NotReady" as const, reason, history: [reason], scrolled, checked: true }
          }
        } as const
      }
      read = true
      clip = answer.value.value.viewport
      translated &&= Matrix.isTranslation(matrix)
      frameOrigin = !translated
        ? undefined
        : frameOrigin === undefined
        ? { x: matrix[2], y: matrix[5] }
        : { x: frameOrigin.x + matrix[2], y: frameOrigin.y + matrix[5] }
    }
  }
  // A round that reads no iframe for its point has them read for the watch alone, scrolling nothing
  if (!read && token !== undefined && route._tag === "Entered" && request.op === "act") {
    const targetFrame = routed.hops.at(-1)?.frame ?? page.id
    const watched = yield* Effect.raceFirst(
      readFrames(
        runtime,
        page,
        routed.hops,
        id,
        at,
        () => ({ watch: { token, frames: request.checks.stable } }),
        false
      ),
      Effect.as(navigationPending(page, targetFrame), { _tag: "Navigating" as const })
    )
    if (watched instanceof Again) return watched
    if (watched._tag === "Navigating") {
      return waitForNavigation ? new Again() : { _tag: "Navigating", frame: targetFrame } as const
    }
  }
  return { _tag: "Prepared", clip, frameOrigin, watch: token } as const
})

/**
 * Prepares the engine realm for an applying round while racing pending navigation in `targetFrame`.
 * Runs before the applying wire call so cold realm setup cannot hold the page's input permit across a stalled
 * cross-document navigation.
 */
const prepareApplyingRealm = Effect.fnUntraced(function*(
  runtime: Runtime,
  page: Model.PageEntry,
  document: Target.DocumentId,
  targetFrame: Target.NavigableId,
  id: Diagnostics.OperationId
): Effect.fn.Return<
  | { readonly _tag: "Realm"; readonly realm: Target.RealmId }
  | { readonly _tag: "Navigating"; readonly frame: Target.NavigableId }
  | Again,
  SendFailure
> {
  if (pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
    return { _tag: "Navigating", frame: targetFrame }
  }
  const outcome = yield* Effect.raceFirst(
    engineRealm(runtime, document).pipe(
      Effect.map((realm) => ({ _tag: "Realm" as const, realm })),
      Effect.catch((error: Adapter.AdapterError | Deadline.Timeout) => {
        if (isMoved(error)) {
          return Cache.invalidate(runtime.engineRealms, document).pipe(
            Effect.as(new Again(reportedGone(document, error)))
          )
        }
        return Effect.fail(fromAdapter(error, id, runtime.backend))
      })
    ),
    Effect.as(navigationPending(page, targetFrame), { _tag: "Navigating" as const, frame: targetFrame })
  )
  if (outcome._tag === "Navigating") return outcome
  if (pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
    return { _tag: "Navigating", frame: targetFrame }
  }
  return outcome
})

/** Whether resolving `steps` in a document requires every ancestor iframe to be `"visible"` (not `"hidden"` or `"rendered"`). */
const stepsRequireVisibleFrame = (steps: ReadonlyArray<Engine.Step>): boolean => {
  let required = false
  for (const step of steps) {
    switch (step._tag) {
      case "Filter":
        if (step.visible === true || (step.has !== null && stepsRequireVisibleFrame(step.has))) {
          required = true
        }
        break
      case "And":
        if (stepsRequireVisibleFrame(step.other)) required = true
        break
      case "Chain":
        if (stepsRequireVisibleFrame(step.steps)) required = true
        break
      case "Or":
        required = required && stepsRequireVisibleFrame(step.other)
        break
    }
  }
  return required
}

/** Whether `steps` can't match in an iframe with no box, which exposes nothing to a role query. */
const stepsRequireBox = (steps: ReadonlyArray<Engine.Step>): boolean => {
  let required = false
  for (const step of steps) {
    switch (step._tag) {
      case "Role":
        if (!step.includeHidden) required = true
        break
      case "Filter":
        if (step.has !== null && stepsRequireBox(step.has)) required = true
        break
      case "And":
        if (stepsRequireBox(step.other)) required = true
        break
      case "Chain":
        if (stepsRequireBox(step.steps)) required = true
        break
      case "Or":
        required = required && stepsRequireBox(step.other)
        break
    }
  }
  return required
}

/** Whether a match can change when its embedding visibility changes, including in either operand of a composition. */
const stepsFilterVisibility = (steps: ReadonlyArray<Engine.Step>): boolean =>
  steps.some((step) => {
    switch (step._tag) {
      case "Filter":
        return step.visible !== null || (step.has !== null && stepsFilterVisibility(step.has)) ||
          (step.hasNot !== null && stepsFilterVisibility(step.hasNot))
      case "And":
      case "Or":
        return stepsFilterVisibility(step.other)
      case "Chain":
        return stepsFilterVisibility(step.steps)
      default:
        return false
    }
  })

/** Matchers that use the routed visibility themselves. Viewport intersection comes from the browser's observer. */
const matcherUsesEmbeddingVisibility = (expectation: Engine.Expectation): boolean =>
  expectation._tag === "Visible" || expectation._tag === "Hidden"

/** Matchers of what an element exposes to accessibility, which in an iframe with no box is nothing. */
const matcherNeedsBox = (expectation: Engine.Expectation): boolean =>
  expectation._tag === "AccessibleName" ||
  ((expectation._tag === "Aria" || expectation._tag === "AccessibleDescription") && !expectation.not)

/** Whether `expectation` requires at least one matching element to pass. */
const positiveExpectation = (expectation: Engine.Expectation): boolean => {
  switch (expectation._tag) {
    case "Title":
    case "Detached":
    case "Hidden":
      return false
    case "Aria":
      return !expectation.document
    case "Viewport":
      return expectation.inViewport
    case "Count":
      return expectation.count > 0
    case "Text":
    case "ContainsText":
    case "Class":
    case "ContainsClass":
      return !expectation.list || expectation.expected.length > 0
    default:
      return true
  }
}

/**
 * The outermost ancestor hop whose frozen `shown` or `inert` state prevents `request` from passing in the child document,
 * or `undefined` when no ancestor hop blocks the round.
 */
const blockingHopIndex = (
  request: Engine.Request,
  last: ReadonlyArray<Engine.Step>,
  hops: ReadonlyArray<Hop>
): number | undefined => {
  if (hops.length === 0) return undefined
  let needsVisible = false
  let needsRendered = false
  let needsBox = false
  if (request.op === "expect") {
    if (
      request.expectation._tag === "Visible" ||
      (positiveExpectation(request.expectation) && stepsRequireVisibleFrame(last))
    ) {
      needsVisible = true
    }
    needsBox = positiveExpectation(request.expectation) &&
      (stepsRequireBox(last) || matcherNeedsBox(request.expectation))
  } else if (request.op === "act") {
    needsVisible = stepsRequireVisibleFrame(last)
    needsRendered = request.checks.visible
    needsBox = request.action._tag === "Scroll" || request.action._tag === "Point" ||
      request.checks.inViewport || request.checks.receivesPointer || stepsRequireBox(last)
  }
  // A hop's inertness is read only for an action that checks it
  const needsShown = needsVisible || needsRendered || needsBox
  const index = hops.findIndex((hop) =>
    hop.inert !== null || (needsShown && (needsVisible
      ? hop.shown !== "visible"
      : hop.shown === "boxless" || (needsRendered && hop.shown === "hidden")))
  )
  return index === -1 ? undefined : index
}

const stopExpectationRound = (
  runtime: Runtime,
  document: Target.DocumentId,
  token: string,
  id: Diagnostics.OperationId
) =>
  releaseInDocument(runtime, document, { op: "expectStop", token }, id).pipe(
    Operation.detached,
    Effect.catchCause((cause) => Effect.logWarning("Expectation round cleanup failed", cause)),
    Effect.forkIn(runtime.model.scope, { startImmediately: true })
  )

/** A change in any embedding document invalidates the visibility passed to the child. */
const embeddingChanged = (
  runtime: Runtime,
  page: Model.PageEntry,
  hops: ReadonlyArray<Hop>,
  token: string,
  cap: number,
  id: Diagnostics.OperationId
) =>
  Effect.raceAllFirst(hops.map((hop, index) => {
    let gone: ReportedGone | undefined
    return sendToDocument(
      runtime,
      page,
      hop.document,
      {
        op: "frameVisibility",
        steps: hop.steps,
        identity: hop.identity,
        current: hop.shown,
        cap,
        token,
        ...shownAt(hops, index)
      },
      id,
      true,
      (reported) => gone = reported
    ).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? Effect.void : stopExpectationRound(runtime, hop.document, token, id)
      ),
      Effect.flatMap((answer) =>
        Option.isNone(answer) || (answer.value._tag === "FrameVisibility" && answer.value.changed)
          ? Effect.succeed({ _tag: "EmbeddingChanged" as const, gone })
          : Effect.never
      )
    )
  }))

/** Re-read the route after a passing child round, including the frame-selection steps and their filters. */
const expectationRouteStillCurrent = Effect.fnUntraced(function*(
  runtime: Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  routed: Routed,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant
): Effect.fn.Return<true | Again, SendFailure> {
  if ((yield* BrowserClock.left(at)) <= 0) return new Again()
  const top = page.state.getUnsafe().status
  if (top._tag !== "Open") return new Again()
  const again = yield* route(runtime, page, top.document.id, split(steps).frames, false, id, at, steps, false).pipe(
    BrowserClock.until(at)
  )
  if (Option.isSome(again) && again.value._tag === "Again") return again.value
  if (Option.isNone(again) || again.value._tag !== "Entered") return new Again()
  const current = again.value.routed
  const state = page.state.getUnsafe()
  const target = state.frames.find((frame) => frame.id === routed.hops.at(-1)?.frame)
  const same = state.status._tag === "Open" && state.status.document.id === top.document.id &&
    target !== undefined && Option.contains(target.document, routed.document) &&
    pendingNavigation(state, page.id, target.id) === undefined &&
    current.document === routed.document && current.hops.length === routed.hops.length &&
    current.hops.every((hop, index) => {
      const prior = routed.hops[index]!
      return hop.document === prior.document && hop.frame === prior.frame && hop.identity === prior.identity &&
        hop.shown === prior.shown
    })
  return same ? true : new Again()
})

type ActRequest = Extract<Engine.Request, { op: "act" }>

type NotReadyResponse = Extract<Engine.Response, { _tag: "NotReady" }>

type Sampled =
  | { readonly _tag: "Still"; readonly seen: ReadonlyArray<FrameBox> }
  | {
    readonly _tag: "Moving"
    readonly response: NotReadyResponse
    readonly samples: FrameSamples
  }
  | Again

type Checked =
  | { readonly _tag: "Still"; readonly seen: ReadonlyArray<FrameBox> }
  | { readonly _tag: "Moving"; readonly response: NotReadyResponse }
  | Again

/** A round's answer while an iframe isn't known to hold still; without a reason, it adds nothing to what was seen. */
const frameNotReady = (reason: Engine.NotReady | undefined): NotReadyResponse => ({
  _tag: "NotReady",
  reason: reason ?? { _tag: "NotStable" },
  history: reason === undefined ? [] : [reason],
  scrolled: false,
  checked: reason !== undefined
})

/**
 * Reads each iframe on the way once, one after another: Firefox holds back answers that leave a page together.
 * Still when each is the iframe the route found and none says it moved or has yet to render.
 */
const readFrames = Effect.fnUntraced(function*(
  runtime: Runtime,
  page: Model.PageEntry,
  hops: ReadonlyArray<Hop>,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  part: (index: number) => Partial<Extract<Engine.Request, { op: "frame" }>>,
  rendered: boolean
): Effect.fn.Return<Checked, SendFailure> {
  const seen: Array<FrameBox> = []
  for (const [index, hop] of hops.entries()) {
    let gone: ReportedGone | undefined
    const asked = part(index)
    // A collect waits for updates, so each is capped by the time left when it is sent
    const request = asked.cap === undefined
      ? asked
      : { ...asked, cap: Math.min(asked.cap, roundCap(yield* BrowserClock.left(at))) }
    const answer = yield* sendToDocument(
      runtime,
      page,
      hop.document,
      {
        op: "frame",
        steps: hop.steps,
        scroll: false,
        point: null,
        identity: hop.identity,
        ...shownAt(hops, index),
        ...request
      },
      id,
      true,
      (reported) => gone = reported
    )
    if (Option.isNone(answer) || answer.value._tag !== "Frame" || answer.value.held !== true) return new Again(gone)
    const { blank, box, moved, unrendered } = answer.value
    if (moved !== undefined) {
      return { _tag: "Moving", response: frameNotReady({ _tag: "NotStable", frame: moved }) }
    }
    if (unrendered === true) {
      const hinted = rendersNone(rendered, blank, request.cap ?? 0)
      return {
        _tag: "Moving",
        response: frameNotReady(hinted ? { _tag: "NoRenderingOpportunity" } : undefined)
      }
    }
    if (box !== undefined) seen.push({ ...box, identity: hop.identity })
  }
  return { _tag: "Still", seen }
})

/**
 * Whether a wait on an iframe, for its watch or for whether a scroller hides it, says the page rendered no frame, by the
 * rule an element's own check follows.
 */
export const rendersNone = (rendered: boolean, blank: boolean | undefined, cap: number): boolean =>
  rendered && blank === true && cap >= 100

/** Watches each iframe on the way, then waits for the watches. */
const watchThrough = Effect.fnUntraced(function*(
  runtime: Runtime,
  page: Model.PageEntry,
  request: ActRequest,
  hops: ReadonlyArray<Hop>,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant
): Effect.fn.Return<Checked, SendFailure> {
  const token = crypto.randomUUID()
  const frames = request.checks.stable
  const started = yield* readFrames(runtime, page, hops, id, at, () => ({ watch: { token, frames } }), false)
  if (started._tag !== "Still") return started
  return yield* readFrames(
    runtime,
    page,
    hops,
    id,
    at,
    () => ({ collect: token, cap: request.cap }),
    request.checks.rendered
  )
})

/**
 * Waits for each iframe on the way to hold still as the element is waited for, in the document that holds it, all at
 * once: the element's box in its own document says nothing of where its frame is.
 */
const sampleFrames = Effect.fnUntraced(function*(
  runtime: Runtime,
  page: Model.PageEntry,
  request: ActRequest,
  hops: ReadonlyArray<Hop>,
  id: Diagnostics.OperationId,
  prior: FrameSamples | undefined
): Effect.fn.Return<Sampled, SendFailure> {
  const answers = yield* Effect.forEach(hops, (hop, index) => {
    let gone: ReportedGone | undefined
    const samples = prior?.[index]
    return Effect.map(
      sendToDocument(
        runtime,
        page,
        hop.document,
        {
          op: "act",
          steps: hop.steps,
          action: { _tag: "Measure", frame: true },
          checks: {
            ...request.checks,
            visible: false,
            enabled: false,
            editable: false,
            notInert: false,
            inViewport: false,
            receivesPointer: false,
            rendered: false
          },
          apply: false,
          cap: request.cap,
          ...(samples === undefined ? {} : { samples }),
          ...shownAt(hops, index)
        },
        id,
        true,
        (reported) => gone = reported
      ),
      (answer) => ({ answer: Option.getOrUndefined(answer), gone })
    )
  }, { concurrency: "unbounded" })
  const seen: Array<FrameBox> = []
  const samples: Array<Engine.StabilitySamples | undefined> = []
  let moving: Extract<Engine.Response, { _tag: "NotReady" }> | undefined
  for (const [index, { answer, gone }] of answers.entries()) {
    if (answer?._tag === "Ready" && answer.box !== undefined) {
      seen.push({ ...answer.box.rect, identity: hops[index]!.identity })
      samples.push(prior?.[index])
    } else if (answer?._tag === "NotReady") {
      moving ??= answer
      samples.push(answer.samples)
    } else {
      // The document ended, or the steps no longer find one iframe: route again
      return new Again(gone)
    }
  }
  return moving === undefined ? { _tag: "Still", seen } : { _tag: "Moving", response: moving, samples }
})

/** Whether a round acts in the page or arms a guard there, so the iframes are checked before it is sent. */
const actsInPage = (request: ActRequest): boolean =>
  request.apply &&
  (Engine.appliesInRound(request.action) || (request.action._tag === "Point" && request.action.guard))

/** The iframes an action's round has to see hold still; none for a capture's, which samples them. */
const framesToCheck = (
  request: Engine.Request | Engine.CooperativeRequest,
  routed: Routed,
  held: FrameEvidence | undefined
) => {
  if (
    request.op !== "act" || !(request.checks.stable > 0) || routed.hops.length === 0 ||
    request.action._tag === "Measure"
  ) return undefined
  // A round with the first round's stability token is compared with what that round saw, if the iframes are the same
  const seen = request.stability !== undefined && request.stability !== "capture" &&
      held?.seen?.length === routed.hops.length &&
      held.seen.every((box, index) => box.identity === routed.hops[index]!.identity)
    ? held.seen
    : undefined
  return { request: request as ActRequest, seen }
}

/**
 * The token a round's readings before its element checks watch the iframes under, for the reading that maps the point,
 * or else the round itself, to collect. None for a round compared with an earlier one's boxes, or one that acts.
 */
const watchToken = (
  request: Engine.Request | Engine.CooperativeRequest,
  routed: Routed,
  held: FrameEvidence | undefined
): string | undefined => {
  const frames = framesToCheck(request, routed, held)
  return frames === undefined || frames.seen !== undefined || actsInPage(frames.request)
    ? undefined
    : crypto.randomUUID()
}

/**
 * An action's round with the check of its iframes: by an earlier round's boxes, by the watch its first readings
 * started (`watchToken`), or, for a round that acts or arms a guard with neither, by a watch collected before it is
 * sent.
 */
const withFrames = <A extends Answer | { readonly _tag: "Restart" } | Navigating | Again, E, R, E2, R2>(
  runtime: Runtime,
  page: Model.PageEntry,
  frames: NonNullable<ReturnType<typeof framesToCheck>>,
  routed: Routed,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  /** The watch the round's first readings started, if it wants one. */
  watch: { readonly token: string | undefined; readonly started: () => string | undefined },
  /** Told that the iframes were watched and waited for before the round, which then has less time left. */
  waited: () => void,
  /** Ends the wait for the iframes before the round is sent, as a navigation does. */
  unsent: <X>(effect: Effect.Effect<X, SendFailure>) => Effect.Effect<X | Navigating | Again, SendFailure | E2, R2>,
  round: Effect.Effect<A, E, R>
): Effect.Effect<A | Answer | Navigating | Again, E | E2 | SendFailure, R | R2> =>
  Effect.gen(function*(): Effect.fn.Return<A | Answer | Navigating | Again, E | E2 | SendFailure, R | R2> {
    const { request, seen } = frames
    const { hops } = routed
    const applying = request.apply && Engine.appliesInRound(request.action)
    const compare = () =>
      readFrames(runtime, page, hops, id, at, (index) => ({ seen: seen![index]! }), request.checks.rendered)
    // Whether the round itself must still ask, after the element's checks, about iframes that no point is mapped through
    const pointless = (answer: A): answer is A & Answer =>
      "response" in answer && answer.response._tag === "Ready" && answer.response.point === null
    if (watch.token !== undefined) {
      const answer = yield* round
      if (!("response" in answer) || answer.response._tag !== "Ready") return answer
      const started = watch.started()
      // A round whose iframes weren't watched is never ready
      if (started === undefined) return { response: frameNotReady(undefined), routed, frameMoved: true }
      if (!pointless(answer)) return { ...answer, watch: started }
      const checked = yield* readFrames(
        runtime,
        page,
        hops,
        id,
        at,
        () => ({ collect: started, cap: request.cap }),
        request.checks.rendered
      )
      if (checked instanceof Again) return checked
      return checked._tag === "Still"
        ? { ...answer, seen: checked.seen }
        : { response: checked.response, routed, frameMoved: true }
    }
    if (seen !== undefined && !applying) {
      // The reading that maps a point compares; a round without one compares here
      const answer = yield* round
      if (!("response" in answer)) return answer
      if (!pointless(answer)) return { ...answer, seen }
      const checked = yield* compare()
      if (checked instanceof Again) return checked
      return checked._tag === "Still"
        ? { ...answer, seen }
        : { response: checked.response, routed, frameMoved: true }
    }
    // Only a round that acts has nothing after it to compare the first round's boxes with
    const before = Effect.gen(function*() {
      if (seen !== undefined) {
        const unmoved = yield* compare()
        if (unmoved instanceof Again) return unmoved
        if (unmoved._tag === "Still") return { _tag: "Still", seen } as const
      }
      const watched = yield* watchThrough(runtime, page, request, hops, id, at)
      waited()
      return watched
    })
    const checked = yield* unsent(before)
    if (checked instanceof Again) return checked
    if (checked._tag === "Navigating") return checked
    if (checked._tag === "Moving") return { response: checked.response, routed, frameMoved: true }
    const answer = yield* round
    return "response" in answer ? { ...answer, seen: checked.seen } : answer
  })

/**
 * Runs a capture's round beside its iframes' samples, which it carries to the next round, so the page keeps none.
 */
const withSamples = <A extends Answer | { readonly _tag: "Restart" } | Navigating | Again, E, R>(
  runtime: Runtime,
  page: Model.PageEntry,
  request: ActRequest,
  routed: Routed,
  id: Diagnostics.OperationId,
  held: FrameEvidence | undefined,
  round: Effect.Effect<A, E, R>
): Effect.Effect<A | Answer | Again, E | SendFailure, R> =>
  Effect.scoped(Effect.gen(function*() {
    const sampling = yield* Effect.forkScoped(
      sampleFrames(runtime, page, request, routed.hops, id, held?.samples)
    )
    const answer = yield* round
    // A round that answers neither way says nothing to carry the samples on with
    if (!("response" in answer) || (answer.response._tag !== "Ready" && answer.response._tag !== "NotReady")) {
      return answer
    }
    const sampled = yield* Fiber.join(sampling)
    if (sampled instanceof Again) return sampled
    if (sampled._tag === "Still") return { ...answer, seen: sampled.seen }
    return answer.response._tag === "Ready"
      ? { response: sampled.response, routed, frameSamples: sampled.samples, frameMoved: true as const }
      : { ...answer, frameSamples: sampled.samples }
  }))

/** Whether a capture's round has iframes to sample. */
const samplesFrames = (
  request: Engine.Request | Engine.CooperativeRequest,
  routed: Routed
): request is ActRequest =>
  request.op === "act" && request.action._tag === "Measure" && request.checks.stable > 0 && routed.hops.length > 0

const sendRoutedImpl = (
  runtime: Runtime,
  page: Model.PageEntry,
  request: Engine.Request,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  waitForNavigation: boolean,
  sending?: ((document: Target.DocumentId) => void) | undefined,
  held?: FrameEvidence | undefined
): Effect.Effect<Answer | Navigating, SendFailure> =>
  Effect.raceFirst(
    // An action's frames are scrolled into view on its way, so they render (QUIRKS.md, Q110); a capture's
    // measure scrolls nothing, since a capture reads the document as it is
    routingOrNavigating<Answer>(
      runtime,
      page,
      stepsOf(request),
      request.op === "act" && request.action._tag !== "Measure",
      id,
      at,
      Effect.fnUntraced(function*(
        route: Route,
        last: ReadonlyArray<Engine.Step>
      ): Effect.fn.Return<Answer | Navigating | Again, SendFailure> {
        if (route._tag === "Answer") return { response: route.response, routed: route.routed }
        const routed = route.routed
        const stale = replaced(routed.document, last)
        if (route._tag === "Entered" && Option.isSome(stale)) return { response: stale.value, routed }
        const watch = watchToken(request, routed, held)
        const prepared = yield* prepareRound(runtime, page, request, route, id, at, waitForNavigation, watch)
        if (prepared._tag === "Navigating") return prepared
        if (prepared._tag === "Again") return prepared
        if (prepared._tag === "Answer") return prepared.answer
        const targetFrame = routed.hops.at(-1)?.frame ?? page.id
        if (!waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
          return { _tag: "Navigating", frame: targetFrame }
        }
        let roundGone: ReportedGone | undefined
        const clip = prepared.clip
        const frameOrigin = prepared.frameOrigin
        const shown = frameShown(routed.hops)
        // Plain title reads need the same isolated world and replay rules, but none of the query engine.
        // Backends without isolated worlds retain the existing shared-world engine path.
        const directTitle = request.op === "title" && !(yield* makesNoWorlds(runtime))
        const blockingIndex = route._tag === "Entered" ? blockingHopIndex(request, last, routed.hops) : undefined
        const filteredByVisibility = request.op === "expect" && shown.frameShown !== undefined &&
          (stepsFilterVisibility(last) || routed.hops.some((hop) => stepsFilterVisibility(hop.steps)))
        const matcherUsesVisibility = request.op === "expect" && matcherUsesEmbeddingVisibility(request.expectation)
        const pendingChild = route._tag === "Entered" && shown.frameShown !== undefined &&
          request.op === "expect" && request.cap > 0
        const watchEmbedding = pendingChild && blockingIndex === undefined &&
            (filteredByVisibility || (shown.frameShown === "visible" && matcherUsesVisibility))
          ? Deferred.makeUnsafe<number>()
          : undefined
        const token =
          (request.op === "expect" && request.expectation._tag === "Viewport") || watchEmbedding !== undefined
            ? crypto.randomUUID()
            : undefined
        const diagnosingBlockedFrame = request.op === "act" && blockingIndex !== undefined && request.cap > 0
        const applying = request.op === "act" && request.apply && !diagnosingBlockedFrame &&
          Engine.appliesInRound(request.action)
        let applyingRealm: Target.RealmId | undefined
        if (!directTitle && applying && !waitForNavigation) {
          const readyRealm = yield* prepareApplyingRealm(runtime, page, routed.document, targetFrame, id)
          if (readyRealm._tag === "Navigating") return readyRealm
          if (readyRealm._tag === "Again") return readyRealm
          applyingRealm = readyRealm.realm
        }
        const guardedPoint = request.op === "act" && request.apply && !diagnosingBlockedFrame &&
            request.action._tag === "Point" && request.action.guard && request.action.guardId !== undefined
          ? request.action.guardId
          : undefined
        let waitCap = 0
        let waitedForFrames = false
        sending?.(routed.document)
        const pending = directTitle
          ? callInDocument(
            runtime,
            routed.document,
            titleRead,
            undefined,
            id,
            undefined,
            true,
            runtime.model.adapter.realm(routed.document, utilityWorld),
            (gone) => roundGone = gone,
            false,
            false,
            false
          )
          : callInDocument(
            runtime,
            routed.document,
            Engine.run,
            Effect.gen(function*() {
              // Recompute after every route and install, including a stale realm's replacement.
              const computedCap = request.op === "expect"
                ? Math.min(request.cap, roundCap(yield* BrowserClock.left(at)))
                : request.op === "act"
                ? request.cap
                : 0
              const blockedWait = blockingIndex !== undefined && computedCap > 0
              waitCap = blockedWait ? computedCap : 0
              if (watchEmbedding !== undefined) yield* Deferred.succeed(watchEmbedding, computedCap)
              const current: Engine.Request = request.op === "expect"
                ? {
                  ...request,
                  ...(token === undefined ? {} : { token }),
                  cap: blockedWait ? 0 : computedCap
                }
                : diagnosingBlockedFrame
                ? { ...request, cap: 0, diagnoseBlockedFrame: true }
                : request.op === "act" && waitedForFrames
                ? { ...request, cap: Math.min(request.cap, roundCap(yield* BrowserClock.left(at))) }
                : request
              return JSON.stringify({
                ...retarget(
                  current.op === "act" && (clip !== undefined || frameOrigin !== undefined)
                    ? {
                      ...current,
                      ...(clip === undefined ? {} : { clip }),
                      ...(frameOrigin === undefined ? {} : { frameOrigin })
                    }
                    : current,
                  last,
                  route._tag === "Missing"
                ),
                ...shown
              })
            }),
            id,
            undefined,
            !applying,
            applyingRealm !== undefined ? Effect.succeed(applyingRealm) : engineRealm(runtime, routed.document),
            (gone) => roundGone = gone,
            // A round that applies an action checks and applies it in one call
            applying,
            applying && Engine.focusesInRound(request.action),
            true,
            request.op === "act" && request.action._tag === "Point" && request.action.reportAs !== undefined
              ? runtime.model.adapter.guardReports
              : undefined
          )
        const owned = token !== undefined
          ? pending.pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) ? Effect.void : stopExpectationRound(runtime, routed.document, token, id)
            )
          )
          : guardedPoint !== undefined
          ? pending.pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : releaseInDocument(runtime, routed.document, { op: "disarm", guard: guardedPoint }, id).pipe(
                  Operation.detached,
                  Effect.ignore,
                  Effect.forkIn(runtime.model.scope, { startImmediately: true })
                )
            )
          )
          : pending
        const child = Effect.map(owned, (value) => ({ _tag: "Value" as const, value, gone: roundGone }))
        const round = watchEmbedding !== undefined && token !== undefined
          ? Effect.raceFirst(
            child,
            Deferred.await(watchEmbedding).pipe(
              Effect.flatMap((cap) =>
                cap > 0 ? embeddingChanged(runtime, page, routed.hops, token, cap, id) : Effect.never
              )
            )
          )
          : child
        const settled = !applying
          ? Effect.raceFirst(
            round,
            Effect.as(navigationPending(page, targetFrame), { _tag: "Navigating" as const })
          )
          : round
        const answered = settled.pipe(
          Effect.flatMap((outcome): Effect.Effect<Answer | Navigating | Again, SendFailure> => {
            if (outcome._tag === "EmbeddingChanged") return Effect.succeed(new Again(outcome.gone))
            if (outcome._tag === "Navigating") {
              return waitForNavigation
                ? Effect.succeed(new Again())
                : Effect.succeed<Answer | Navigating>({ _tag: "Navigating", frame: targetFrame })
            }
            return Option.match(outcome.value, {
              onNone: () =>
                !waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined
                  ? Effect.succeed<Answer | Navigating>({ _tag: "Navigating", frame: targetFrame })
                  : Effect.succeed(new Again(outcome.gone)),
              onSome: (value) =>
                value.type === "string"
                  ? Effect.flatMap(
                    Effect.map(decode(value.value), (decoded) => withFrameInert(decoded, hopsInert(routed.hops))),
                    Effect.fnUntraced(function*(response) {
                      // A child reply can win the race before an ancestor watch reports the same change.
                      if (
                        pendingChild && (filteredByVisibility || matcherUsesVisibility) &&
                        response._tag === "Expected" && response.passed
                      ) {
                        const still = yield* expectationRouteStillCurrent(
                          runtime,
                          page,
                          stepsOf(request),
                          routed,
                          id,
                          at
                        )
                        if (still !== true) return still
                      }
                      if (
                        blockingIndex !== undefined &&
                        waitCap > 0 &&
                        ((response._tag === "Expected" && !response.passed) || response._tag === "NotReady")
                      ) {
                        if (!waitForNavigation) {
                          return { response, routed }
                        }
                        // The answer is held until the watch ends, so it ends as a round does, ahead of the deadline
                        const leftCap = Math.min(waitCap, roundCap(yield* BrowserClock.left(at)))
                        if (leftCap <= 0) {
                          return { response, routed }
                        }
                        const hop = routed.hops[blockingIndex]!
                        const hopFrame = blockingIndex === 0 ? page.id : routed.hops[blockingIndex - 1]!.frame
                        let watchGone: ReportedGone | undefined
                        const watched = yield* Effect.raceFirst(
                          Effect.map(
                            sendToDocument(
                              runtime,
                              page,
                              hop.document,
                              {
                                op: "frameVisibility",
                                steps: hop.steps,
                                identity: hop.identity,
                                current: hop.shown,
                                ...(request.op === "act" && request.checks.notInert
                                  ? { inert: hop.inert !== null }
                                  : {}),
                                cap: leftCap,
                                ...shownAt(routed.hops, blockingIndex)
                              },
                              id,
                              true,
                              (gone) => watchGone = gone
                            ),
                            (watchedValue) => ({ _tag: "Value" as const, value: watchedValue, gone: watchGone })
                          ),
                          Effect.as(
                            Effect.raceFirst(navigationPending(page, hopFrame), navigationPending(page, targetFrame)),
                            { _tag: "Navigating" as const }
                          )
                        )
                        if (
                          watched._tag === "Navigating" ||
                          Option.isNone(watched.value) ||
                          (watched.value.value._tag === "FrameVisibility" && watched.value.value.changed)
                        ) {
                          return new Again(watched._tag === "Value" ? watched.gone : undefined)
                        }
                      }
                      return { response, routed }
                    })
                  )
                  : Effect.die(new Error("The engine answered with something other than text"))
            })
          })
        )
        // A blocked frame's round only says why it is blocked
        if (blockingIndex !== undefined) return yield* answered
        if (samplesFrames(request, routed)) {
          return yield* withSamples(runtime, page, request, routed, id, held, answered)
        }
        const frames = framesToCheck(request, routed, held)
        if (frames === undefined) return yield* answered
        return yield* withFrames(
          runtime,
          page,
          frames,
          routed,
          id,
          at,
          { token: watch, started: () => prepared.watch },
          () => {
            waitedForFrames = true
          },
          // Before the round is sent, a navigation in the target frame must still end the wait
          (effect) =>
            applying ? effect : Effect.raceFirst(
              effect,
              Effect.as(
                navigationPending(page, targetFrame),
                waitForNavigation ? new Again() : { _tag: "Navigating" as const, frame: targetFrame }
              )
            ),
          answered
        )
      }),
      waitForNavigation,
      request.op === "act" && request.checks.notInert
    ),
    promptBlocked(page)
  )

/**
 * Sends the engine a request in the document its steps lead to (the page's current document, or a frame's) and
 * returns its answer, going again when a document on the way ends, until `at`.
 */
export const sendRouted = (
  runtime: Runtime,
  page: Model.PageEntry,
  request: Engine.Request,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  /**
   * Told the document each round's request goes to, before it is sent: a caller that must undo what the request
   * does there, as a capture's masks, owns it from before it can run.
   */
  sending?: ((document: Target.DocumentId) => void) | undefined,
  held?: FrameEvidence | undefined
): Effect.Effect<Answer, SendFailure> =>
  Effect.flatMap(
    sendRoutedImpl(runtime, page, request, id, at, true, sending, held),
    (result) =>
      "_tag" in result
        ? Effect.die(new Error("sendRouted waited for navigation yet returned Navigating"))
        : Effect.succeed(result)
  )

/**
 * Sends an action or trigger probe request; when `final` is `true` (under the page's input permit), returns
 * `Navigating` immediately instead of waiting on `awaitNavigations`.
 */
export const sendAction = (
  runtime: Runtime,
  page: Model.PageEntry,
  request: Engine.Request,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  final: boolean,
  held?: FrameEvidence | undefined
): Effect.Effect<Answer | Navigating, SendFailure> =>
  sendRoutedImpl(runtime, page, request, id, at, !final, undefined, held)

let cooperativeSessions = 0

/**
 * The opted-in driver. The hook probes triggers through ordinary routing on their OWN pages/frames; it never
 * runs under a browser-side check. An apply hook returns restart, releasing the caller's input permit first.
 * This is a sequence of document-bound handshakes, not an atomic snapshot across frames.
 */
export const sendCooperative = <E, R>(
  runtime: Runtime,
  page: Model.PageEntry,
  request: Engine.CooperativeRequest,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  beforeCheck: (routed: Routed, final: boolean) => Effect.Effect<"continue" | "invalidate" | "restart", E, R>,
  options?: { readonly final?: boolean; readonly held?: FrameEvidence | undefined }
): Effect.Effect<Answer | { readonly _tag: "Restart" } | Navigating, SendFailure | E, R> => {
  const waitForNavigation = options?.final !== true
  const handlerRunsNow = Effect.map(Operation.current, (record) => Option.getOrUndefined(record)?.handlerRuns)
  return Effect.flatMap(
    handlerRunsNow,
    (handlerRuns) =>
      routingOrNavigating<Answer | { readonly _tag: "Restart" }, E, R>(
        runtime,
        page,
        request.steps ?? [],
        request.op === "act",
        id,
        at,
        (routed, last) =>
          Effect.gen(function*(): Effect.fn.Return<
            Answer | { readonly _tag: "Restart" } | Navigating | Again,
            SendFailure | E,
            R
          > {
            if (routed._tag === "Answer") return { response: routed.response, routed: routed.routed }
            const destination = routed.routed
            const stale = replaced(destination.document, last)
            if (routed._tag === "Entered" && Option.isSome(stale)) {
              return { response: stale.value, routed: destination }
            }
            const watch = watchToken(request, destination, options?.held)
            let prepared = yield* prepareRound(runtime, page, request, routed, id, at, waitForNavigation, watch)
            if (prepared._tag === "Navigating") return prepared
            if (prepared._tag === "Again") return prepared
            if (prepared._tag === "Answer") return prepared.answer
            const targetFrame = destination.hops.at(-1)?.frame ?? page.id
            if (!waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
              return { _tag: "Navigating", frame: targetFrame }
            }
            const session = `cooperative-${++cooperativeSessions}-${Math.random().toString(36).slice(2)}`
            let started = false
            let completed = false
            // The answer the page gave and kept a copy of, held while it is asked to drop the copy
            let received: Answer | undefined
            type Payload<T> = T extends unknown ? Omit<T, "document" | "operation" | "session"> : never
            // What the latest round's own command heard was gone, never a cleanup's
            let commandGone: ReportedGone | undefined
            const applying = request.op === "act" && request.apply && Engine.appliesInRound(request.action)
            const guardedPoint = request.op === "act" && request.apply &&
                request.action._tag === "Point" && request.action.guard && request.action.guardId !== undefined
              ? request.action.guardId
              : undefined
            const command = (
              value: Payload<Engine.CooperativeCommand>,
              preparedRealm?: Target.RealmId,
              onGone?: (gone: ReportedGone) => void
            ): Effect.Effect<Option.Option<Engine.CooperativeResponse>, SendFailure> => {
              // Only an authorized non-restart resume can check and apply; `start`, `restart`, and cleanup never mutate.
              const commandApplies = applying && value.command === "resume" && value.decision !== "restart"
              return Effect.flatMap(
                callInDocument(
                  runtime,
                  destination.document,
                  Engine.cooperate,
                  Effect.gen(function*() {
                    // Compute after cold engine setup, immediately before the wire call, not before routing/probing.
                    const remaining = value.command === "start" || value.command === "resume"
                      ? yield* BrowserClock.left(at) :
                      undefined
                    return JSON.stringify({
                      ...value,
                      ...(value.command === "start" ?
                        { budget: Math.min(value.budget, remaining!) } :
                        value.command === "resume"
                        ? { left: Math.min(value.left, remaining!) }
                        : {}),
                      document: destination.document,
                      operation: id,
                      session
                    })
                  }),
                  id,
                  undefined,
                  !commandApplies,
                  preparedRealm !== undefined
                    ? Effect.succeed(preparedRealm)
                    : engineRealm(runtime, destination.document),
                  onGone,
                  commandApplies,
                  commandApplies && Engine.focusesInRound(request.action)
                ),
                (reply) => {
                  if (Option.isNone(reply)) return Effect.succeed(Option.none<Engine.CooperativeResponse>())
                  if (reply.value.type !== "string") {
                    return Effect.die(new Error("Cooperative engine answered without text"))
                  }
                  return Engine.decodeCooperativeResponse(reply.value.value).pipe(
                    Effect.map(Option.some),
                    Effect.mapError((error): SendFailure => ({
                      _tag: "Reason",
                      reason: new Reason.BackendFailure({
                        kind: "IncompatibleResponse",
                        method: "engine.cooperative",
                        hint: error.message,
                        cause: error
                      })
                    }))
                  )
                }
              )
            }
            // Evidence collection/acknowledgement is bounded cleanup, never another readiness check. It often starts
            // after the deadline, so each command is an operation of its own, whose 250 ms bound both its wait for the
            // engine's realm and its wait for the page's answer.
            const cleanupCommand = (value: Payload<Engine.CooperativeCommand>) =>
              command(value).pipe(
                Operation.apart("cooperative.cleanup", Duration.millis(250)),
                Effect.catch(() => Effect.succeed(Option.none<Engine.CooperativeResponse>()))
              )
            const timedOut = Effect.fnUntraced(function*(): Effect.fn.Return<Answer, SendFailure> {
              const answer = yield* cleanupCommand({ command: "finish" })
              if (Option.isSome(answer) && answer.value._tag === "Done") {
                const response = answer.value.response
                // An interrupted hook must never turn the triggering operation into a success.
                if (response._tag === "NotReady" || response._tag === "Expected" && !response.passed) {
                  completed = true
                  return answered(response)
                }
              }
              return yield* Effect.fail<SendFailure>({
                _tag: "Deadline",
                hint: "The cooperative timeout evidence is unavailable after deadline cleanup"
              })
            })
            // Disposal alone is not evidence of navigation: compare the target and its whole ancestor route.
            const unchangedRoute = Effect.gen(function*() {
              if (!waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, page.id) !== undefined) {
                return { _tag: "Navigating" as const, frame: page.id }
              }
              const top = yield* Effect.raceFirst(
                Effect.map(openState(page, id), (state) => ({ _tag: "Open" as const, state })),
                Effect.as(navigationPending(page, page.id), { _tag: "Navigating" as const })
              )
              if (top._tag === "Navigating") {
                return waitForNavigation
                  ? { _tag: "Changed" as const }
                  : { _tag: "Navigating" as const, frame: page.id }
              }
              if (!waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, page.id) !== undefined) {
                return { _tag: "Navigating" as const, frame: page.id }
              }
              const again = yield* route(
                runtime,
                page,
                top.state.document.id,
                split(request.steps ?? []).frames,
                request.op === "act",
                id,
                at,
                request.steps ?? [],
                waitForNavigation,
                request.op === "act" && request.checks.notInert
              )
              if (again._tag === "Navigating") return again
              if (again._tag === "Again") return { _tag: "Changed" as const, gone: again.gone }
              if (
                again._tag === "Answer" || again._tag !== routed._tag ||
                again.routed.document !== destination.document ||
                again.routed.hops.length !== destination.hops.length ||
                again.routed.hops.some((hop, index) =>
                  hop.document !== destination.hops[index]!.document ||
                  hop.frame !== destination.hops[index]!.frame
                )
              ) return { _tag: "Changed" as const }
              return { _tag: "Same" as const, route: again }
            })
            let currentShown = frameShown(destination.hops).frameShown
            let currentInert = JSON.stringify(hopsInert(destination.hops))
            // The latest reason an iframe on the way was inert, which names the inert answers the session kept
            let inertBy = hopsInert(destination.hops)
            const answered = (response: Engine.Response): Answer => ({
              response: withFrameInert(response, inertBy),
              routed: destination
            })
            let navigated = false
            let rewatched: ReadonlyArray<FrameBox> | undefined
            let waitedForFrames = false
            const navigationResult = (): Again | Navigating =>
              waitForNavigation
                ? new Again()
                : {
                  _tag: "Navigating",
                  frame: targetFrame
                }
            const raceNavigation = <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) =>
              Effect.raceFirst(
                Effect.map(effect, (value) => ({ _tag: "Value" as const, value })),
                Effect.as(navigationPending(page, targetFrame), { _tag: "Navigating" as const })
              )
            const drive = Effect.gen(function*(): Effect.fn.Return<
              Answer | { readonly _tag: "Restart" } | Navigating | Again | "Expired",
              SendFailure | E,
              R
            > {
              const budget = yield* BrowserClock.left(at)
              // A round routed again after a handler ran starts its stability count over
              let sent = request
              if (sent.op === "act" && (yield* handlerRunsNow) !== handlerRuns) {
                const { samples: _samples, ...fresh } = sent
                sent = fresh
              }
              const current = {
                ...retarget(
                  sent.op === "act" && prepared._tag === "Prepared" &&
                    (prepared.clip !== undefined || prepared.frameOrigin !== undefined)
                    ? {
                      ...sent,
                      ...(prepared.clip === undefined ? {} : { clip: prepared.clip }),
                      ...(prepared.frameOrigin === undefined ? {} : { frameOrigin: prepared.frameOrigin })
                    }
                    : sent,
                  last,
                  routed._tag === "Missing"
                ),
                // The iframes were waited for since the round's cap was worked out
                ...(request.op === "act" && waitedForFrames ? { cap: Math.min(request.cap, roundCap(budget)) } : {}),
                ...frameShown(destination.hops)
              } as Engine.CooperativeRequest
              started = true
              const initial = yield* raceNavigation(
                command(
                  { command: "start", request: current, budget, final: options?.final === true },
                  undefined,
                  (gone) => commandGone = gone
                )
              )
              if (initial._tag === "Navigating") {
                navigated = true
                return navigationResult()
              }
              let reply = initial.value
              while (Option.isSome(reply)) {
                const response = reply.value
                if (response._tag === "Done") {
                  if (response.retained === true) {
                    received = answered(response.response)
                    if (!waitForNavigation) {
                      const cancel = yield* Effect.ignore(cleanupCommand({ command: "cancel" })).pipe(
                        Effect.forkIn(runtime.model.scope, { startImmediately: true })
                      )
                      if (pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) === undefined) {
                        yield* Effect.raceFirst(
                          Effect.asVoid(Fiber.join(cancel)),
                          Effect.asVoid(navigationPending(page, targetFrame))
                        )
                      }
                    } else {
                      yield* cleanupCommand({ command: "cancel" })
                    }
                  }
                  completed = true
                  return answered(response.response)
                }
                if (response._tag === "Restart") {
                  completed = true
                  return { _tag: "Restart" } as const
                }
                if (response._tag === "Departed") return new Again()
                if (response._tag === "Disposed") {
                  const checked = yield* raceNavigation(unchangedRoute)
                  if (checked._tag === "Navigating") {
                    navigated = true
                    completed = true
                    return navigationResult()
                  }
                  if (checked.value._tag === "Navigating") {
                    completed = true
                    return checked.value
                  }
                  if (checked.value._tag === "Changed") return new Again(checked.value.gone)

                  return yield* Effect.fail<SendFailure>({
                    _tag: "Reason",
                    reason: new Reason.BackendFailure({
                      kind: "Rejected",
                      method: "engine.cooperative",
                      hint:
                        "The cooperative continuation answer is unavailable (disposed or evicted); the round was not restarted"
                    })
                  })
                }
                const checkedDecision = yield* raceNavigation(beforeCheck(destination, response.final))
                if (checkedDecision._tag === "Navigating") {
                  navigated = true
                  return navigationResult()
                }
                let decision = checkedDecision.value
                const left = yield* BrowserClock.left(at)
                if (left <= 0) return "Expired" as const
                if (decision === "restart") {
                  const restarted = yield* raceNavigation(
                    command(
                      { command: "resume", token: response.token, left, decision },
                      undefined,
                      (gone) => commandGone = gone
                    )
                  )
                  if (restarted._tag === "Navigating") {
                    navigated = true
                    return navigationResult()
                  }
                  reply = restarted.value
                  continue
                }
                const again = yield* raceNavigation(unchangedRoute)
                if (again._tag === "Navigating") {
                  navigated = true
                  return navigationResult()
                }
                if (again.value._tag === "Navigating") {
                  navigated = true
                  return again.value
                }
                if (again.value._tag === "Changed") return new Again(again.value.gone)
                const nextShown = frameShown(again.value.route.routed.hops).frameShown
                const nextBy = hopsInert(again.value.route.routed.hops)
                const nextInert = JSON.stringify(nextBy)
                inertBy = nextBy ?? inertBy
                if (request.op === "act" && (nextShown !== currentShown || nextInert !== currentInert)) {
                  currentShown = nextShown
                  currentInert = nextInert
                  if (decision === "continue") decision = "invalidate"
                }
                // A handler invalidates viewport coordinates as well as samples and resolved elements.
                if (decision === "invalidate") {
                  const reprepared = yield* raceNavigation(
                    prepareRound(runtime, page, request, again.value.route, id, at, waitForNavigation, watch)
                  )
                  if (reprepared._tag === "Navigating") {
                    navigated = true
                    return navigationResult()
                  }
                  prepared = reprepared.value
                  if (prepared._tag === "Navigating") {
                    navigated = true
                    return prepared
                  }
                  if (prepared._tag === "Again") return prepared
                  if (prepared._tag === "Answer") return prepared.answer
                  // A handler may have set an iframe moving, so a round that acts waits for them again before it does
                  const frames = framesToCheck(request, again.value.route.routed, undefined)
                  if (frames !== undefined && actsInPage(frames.request)) {
                    const checked = yield* raceNavigation(
                      watchThrough(runtime, page, frames.request, again.value.route.routed.hops, id, at)
                    )
                    if (checked._tag === "Navigating") {
                      navigated = true
                      return navigationResult()
                    }
                    if (checked.value instanceof Again) return checked.value
                    if (checked.value._tag === "Moving") {
                      return { response: checked.value.response, routed: destination, frameMoved: true as const }
                    }
                    rewatched = checked.value.seen
                  }
                }
                const resumePayload = {
                  command: "resume" as const,
                  token: response.token,
                  left,
                  decision,
                  ...(prepared._tag === "Prepared" && prepared.clip !== undefined ? { clip: prepared.clip } : {}),
                  ...(prepared._tag === "Prepared" && prepared.frameOrigin !== undefined
                    ? { frameOrigin: prepared.frameOrigin }
                    : {}),
                  ...frameShown(again.value.route.routed.hops),
                  // Said either way, so a session that began behind an inert iframe learns it no longer is
                  ...(again.value.route.routed.hops.length === 0 ? {} : { frameInert: nextBy !== null })
                }
                if (!applying) {
                  const resumed = yield* raceNavigation(command(resumePayload, undefined, (gone) => commandGone = gone))
                  if (resumed._tag === "Navigating") {
                    navigated = true
                    return navigationResult()
                  }
                  reply = resumed.value
                } else {
                  let applyingRealm: Target.RealmId | undefined
                  if (!waitForNavigation) {
                    if (pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
                      navigated = true
                      return navigationResult()
                    }
                    const readyRealm = yield* prepareApplyingRealm(runtime, page, destination.document, targetFrame, id)
                    if (readyRealm._tag === "Navigating") {
                      navigated = true
                      return navigationResult()
                    }
                    if (readyRealm._tag === "Again") return readyRealm
                    applyingRealm = readyRealm.realm
                  }
                  reply = yield* command(resumePayload, applyingRealm, (gone) => commandGone = gone)
                }
              }
              if (!waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
                navigated = true
                return { _tag: "Navigating", frame: targetFrame }
              }
              return new Again(commandGone)
            })
            const driven = drive.pipe(
              BrowserClock.until(at),
              Effect.flatMap((answer) => {
                // The deadline cut short only the wait for the page to drop its copy, which `finish` would find gone
                if (Option.isNone(answer) && received !== undefined) {
                  completed = true
                  return Effect.succeed(received)
                }
                if (Option.isNone(answer)) return timedOut()
                return answer.value === "Expired" ? timedOut() : Effect.succeed(answer.value)
              }),
              Effect.ensuring(Effect.suspend(() => {
                if (!started || completed) return Effect.void
                const disarm = guardedPoint === undefined
                  ? Effect.void
                  : releaseInDocument(runtime, destination.document, { op: "disarm", guard: guardedPoint }, id).pipe(
                    Operation.detached,
                    Effect.ignore,
                    Effect.forkIn(runtime.model.scope, { startImmediately: true }),
                    Effect.asVoid
                  )
                const cancel = Effect.ignore(cleanupCommand({ command: "cancel" }))
                const cleanup = navigated ||
                    (!waitForNavigation &&
                      pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined)
                  ? cancel.pipe(Effect.forkIn(runtime.model.scope, { startImmediately: true }), Effect.asVoid)
                  : cancel
                return Effect.andThen(disarm, cleanup)
              }))
            )
            const frames = framesToCheck(request, destination, options?.held)
            const checked = samplesFrames(request, destination)
              ? withSamples(runtime, page, request, destination, id, options?.held, driven)
              : frames === undefined
              ? driven
              : withFrames(
                runtime,
                page,
                frames,
                destination,
                id,
                at,
                { token: watch, started: () => prepared._tag === "Prepared" ? prepared.watch : undefined },
                () => {
                  waitedForFrames = true
                },
                (effect) =>
                  applying ? effect : Effect.map(
                    raceNavigation(effect),
                    (raced) => raced._tag === "Value" ? raced.value : navigationResult()
                  ),
                driven
              )
            return yield* checked.pipe(
              // What a handler's round saw of the iframes replaces what was seen before it
              Effect.map((answer) =>
                rewatched !== undefined && "response" in answer ? { ...answer, seen: rewatched } : answer
              ),
              Effect.raceFirst(promptBlocked(page))
            )
          }),
        waitForNavigation,
        request.op === "act" && request.checks.notInert
      )
  )
}

/** `sendRouted`'s answer alone. */
export const send = (
  runtime: Runtime,
  page: Model.PageEntry,
  request: Engine.Request,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant
): Effect.Effect<Engine.Response, SendFailure> =>
  Effect.map(sendRouted(runtime, page, request, id, at), (answer) => answer.response)

/**
 * Sends a request to one document of a page's, such as the guard's `disarm` to the document it was armed in:
 * `None` when the document has ended, which `onGone` hears of, or when it is there and its engine is missing or
 * answered with something other than text. A dialog nothing will decide fails it at once, as it does `send`.
 */
export const sendToDocument = (
  runtime: Runtime,
  page: Model.PageEntry,
  document: Target.DocumentId,
  request: Engine.Request,
  id: Diagnostics.OperationId,
  /**
   * Whether a request whose realm went after it was sent may be sent again, as `None`. A request that may have
   * changed the page, such as an insertion, isn't: it fails instead.
   */
  replay = true,
  // Called when the document or its realm was gone, so `None` is not a live document's missing engine or malformed
  // answer; with nothing where the model no longer has the document
  onGone?: (gone?: ReportedGone) => void
): Effect.Effect<Option.Option<Engine.Response>, SendFailure> =>
  Effect.raceFirst(
    Effect.suspend(() =>
      Option.isSome(runtime.model.document(document))
        ? callInDocument(
          runtime,
          document,
          Engine.run,
          JSON.stringify(request),
          id,
          undefined,
          replay,
          engineRealm(runtime, document),
          onGone,
          request.op === "insert",
          request.op === "act" && request.apply && Engine.focusesInRound(request.action)
        ).pipe(
          Effect.flatMap((value) =>
            Option.isSome(value) && value.value.type === "string"
              ? Effect.asSome(decode(value.value.value))
              : Effect.succeedNone
          )
        )
        : Effect.sync(() => {
          onGone?.()
          return Option.none()
        })
    ),
    promptBlocked(page)
  )

/** The text of input that is one `InsertText` alone, for a backend that inserts it through the engine. */
export const insertsInPage = (
  runtime: Runtime,
  events: ReadonlyArray<Adapter.InputEvent>
): Option.Option<{ readonly text: string; readonly beforeInput: boolean }> => {
  const insertion = runtime.model.adapter.textInsertion
  const event = events[0]
  return insertion === "native" || events.length !== 1 || event?._tag !== "InsertText"
    ? Option.none()
    : Option.some({ text: event.text, beforeInput: insertion === "beforeInputAndEditingCommand" })
}

/**
 * Inserts text through the page's editing command, in the document that has focus, the deepest across frames,
 * for a backend whose protocol has no command to insert text (`Adapter.textInsertion`). With `beforeInput`, the
 * engine first dispatches the cancelable `beforeinput` the browser leaves out of the command, and inserts nothing
 * when the page cancels it, which still succeeds with `"inserted"`: the text reached the page. Succeeds with
 * `"nothing"` when the editing command inserted nothing, as where the focus isn't in an editable element, or the
 * focused frame went before the text reached it, and with `"declined"` when an armed fill guard stopped the text.
 */
export const insertText = (
  runtime: Runtime,
  page: Model.PageEntry,
  text: string,
  beforeInput: boolean,
  id: Diagnostics.OperationId,
  fill?: boolean
): Effect.Effect<"inserted" | "declined" | "nothing", SendFailure> =>
  Effect.gen(function*() {
    const { at } = yield* Operation.budget
    let document: Target.DocumentId = (yield* openState(page, id)).document.id
    const follow = followDocuments(runtime, page, at)
    let again = follow()
    let current: Target.NavigableId = page.id
    // Set once the focus, which the script couldn't see, was found to be in `document`
    let here = false
    // Set where `document` said it has the focus, rather than the browser naming its frame, so the insertion asks again
    let claimed = false
    const restart = Effect.fnUntraced(function*(gone: ReportedGone | undefined) {
      yield* Effect.yieldNow
      yield* again(gone)
      again = follow()
      document = (yield* openState(page, id)).document.id
      current = page.id
      here = false
      claimed = false
    })
    // Each round goes one frame deeper; a document that ends before its request is sent starts the walk again
    // from the top, until the operation's deadline
    while (true) {
      if ((yield* BrowserClock.left(at)) <= 0) return yield* Effect.fail<SendFailure>({ _tag: "Deadline" })
      // Never sent again: once sent, the page may have handled the input, so a realm lost after that fails
      let gone: ReportedGone | undefined
      const request: Engine.Request = {
        op: "insert",
        text,
        beforeInput,
        ...(page.state.getUnsafe().frames.some((frame) => frame.parent === current) ? { frames: true } : {}),
        ...(here ? { here } : {}),
        ...(claimed ? { claimed } : {}),
        ...(fill === true ? { fill } : {})
      }
      const answer: Option.Option<Engine.Response> = yield* sendToDocument(
        runtime,
        page,
        document,
        request,
        id,
        false,
        (reported) => gone = reported
      )
      if (Option.isNone(answer)) {
        yield* restart(gone)
        continue
      }
      const response: Engine.Response = answer.value
      if (response._tag === "Inserted") {
        return response.inserted ? "inserted" : response.declined ? "declined" : "nothing"
      }
      // The focus left a child frame after it said it had it
      if (response._tag === "FocusLeft") {
        yield* restart(undefined)
        continue
      }
      if (response._tag === "FocusHidden") {
        const led: HiddenFocus = yield* hiddenFocus(runtime, page, document, current, response.kept, id)
        if (led._tag === "Nothing") return "nothing"
        // Nothing has been inserted, so the walk starts again as for a document that ended before its request
        if (led._tag === "Moved") yield* restart(led.gone)
        else if (led._tag === "Here") here = true
        else if (led._tag === "Child") {
          document = led.document
          current = led.frame
          here = false
          claimed = true
        } else {
          const next = yield* runtime.model.documentOf(led.frame)
          if (Option.isNone(next)) return "nothing"
          document = next.value
          current = led.frame
          here = false
          claimed = false
        }
        continue
      }
      if (response._tag !== "InFrame") return "nothing"
      const found: Option.Option<Element> = yield* elementIn(
        runtime,
        document,
        [
          { _tag: "Css", selector: response.selector },
          { _tag: "Nth", index: response.index }
        ],
        null,
        id,
        // The focus leads here, not a route: the lookup is by position, which judges no visibility
        undefined
      )
      if (Option.isNone(found) || found.value._tag !== "Found") return "nothing"
      const held: Option.Option<
        { readonly frame: Target.NavigableId; readonly document: Option.Option<Target.DocumentId> }
      > = yield* runtime.model.adapter.contentFrame(found.value.node).pipe(
        Effect.map(Option.map((frame) => ({ frame, document: Option.none<Target.DocumentId>() }))),
        Effect.catch((error) =>
          !Deadline.isTimeout(error) && error.reason._tag === "Unsupported"
            ? focusedChild(runtime, page, current, id).pipe(
              Effect.map((child) => Option.some({ frame: child.frame, document: Option.some(child.document) }))
            )
            : Effect.fail(fromAdapter(error, id, runtime.backend))
        )
      )
      if (Option.isNone(held)) return "nothing"
      // A child that said it has the focus is sent the text in the document that said so
      const next: Option.Option<Target.DocumentId> = Option.isSome(held.value.document)
        ? held.value.document
        : yield* runtime.model.documentOf(held.value.frame)
      if (Option.isNone(next)) return "nothing"
      claimed = Option.isSome(held.value.document)
      document = next.value
      current = held.value.frame
      here = false
    }
  })

/** Where the focus of a document is, for one whose script can't see it: see `hiddenFocus`. */
type HiddenFocus =
  | { readonly _tag: "Here" }
  | { readonly _tag: "Frame"; readonly frame: Target.NavigableId }
  /** A child frame whose `document` said it has the focus, which may have left it since. */
  | { readonly _tag: "Child"; readonly frame: Target.NavigableId; readonly document: Target.DocumentId }
  | { readonly _tag: "Nothing" }
  | { readonly _tag: "Moved"; readonly gone: ReportedGone }

/**
 * Where the focus is in `document`, the frame `current`'s, when the page script can't see past a shadow host: asked of
 * the browser, which sees into closed shadow roots, or, where it can't say which element has the focus, of the child
 * frames. Where none of those has it, an element the script sees that takes text, or the body (`kept`), is where it is.
 */
const hiddenFocus = (
  runtime: Runtime,
  page: Model.PageEntry,
  document: Target.DocumentId,
  current: Target.NavigableId,
  kept: boolean,
  id: Diagnostics.OperationId
): Effect.Effect<HiddenFocus, SendFailure> => {
  const here: HiddenFocus = { _tag: "Here" }
  const nothing: HiddenFocus = { _tag: "Nothing" }
  const into = (frame: Target.NavigableId): HiddenFocus => ({ _tag: "Frame", frame })
  const asked = Effect.gen(function*() {
    const focused = yield* runtime.model.adapter.focusedElement(document, utilityWorld)
    if (Option.isNone(focused) || !framingElements.includes(focused.value.localName)) return here
    const frame = yield* runtime.model.adapter.contentFrame(focused.value.node)
    return Option.match(frame, { onNone: () => nothing, onSome: into })
  })
  const answered = asked.pipe(
    Effect.catch((error): Effect.Effect<HiddenFocus, SendFailure> => {
      if (Deadline.isTimeout(error)) return Effect.fail(fromAdapter(error, id, runtime.backend))
      if (error.reason._tag === "Gone" && isMoved(error)) {
        return Effect.succeed({ _tag: "Moved", gone: { document, target: error.reason.target } })
      }
      if (error.reason._tag !== "Unsupported") return Effect.fail(fromAdapter(error, id, runtime.backend))
      return focusedChild(runtime, page, current, id, "may be in a frame inside a closed shadow root").pipe(
        Effect.map((child): HiddenFocus => ({ _tag: "Child", ...child })),
        Effect.catch((failure) =>
          kept && failure._tag === "Reason" && failure.reason._tag === "Unsupported"
            ? Effect.succeed(here)
            : Effect.fail(failure)
        )
      )
    })
  )
  return Effect.raceFirst(answered, promptBlocked(page))
}

/**
 * The child frame of `parent` whose document has the focus, and that document, for a focused element whose frame the
 * backend can't name. The children are asked at once and the first to say so wins, so one that is navigating or can't
 * answer counts as not having it. Fails as unsupported when none has it, as when the page's window has no system focus.
 */
const focusedChild = (
  runtime: Runtime,
  page: Model.PageEntry,
  parent: Target.NavigableId,
  id: Diagnostics.OperationId,
  /** Why the children are asked, as the failure says it. */
  where = "is in an element whose frame this browser can't name"
): Effect.Effect<{ readonly frame: Target.NavigableId; readonly document: Target.DocumentId }, SendFailure> =>
  Effect.suspend(() => {
    const state = page.state.getUnsafe()
    const unfocused: SendFailure = {
      _tag: "Reason",
      reason: new Reason.Unsupported({
        capability: "frames.contentFrame",
        backend: runtime.backend,
        hint: `the focus ${where}, and no child frame says it has the focus`
      })
    }
    const asked = state.frames
      .filter((frame) => frame.parent === parent && pendingNavigation(state, page.id, frame.id) === undefined)
      .map((frame) =>
        Effect.gen(function*() {
          const document = yield* runtime.model.documentOf(frame.id)
          if (Option.isNone(document)) return yield* Effect.fail(unfocused)
          const answer = yield* Effect.raceFirst(
            askIn(runtime, document.value, { op: "hasFocus" }, id),
            navigationPending<Engine.Response>(page, frame.id)
          )
          return Option.isSome(answer) && answer.value._tag === "HasFocus" && answer.value.focused
            ? { frame: frame.id, document: document.value }
            : yield* Effect.fail(unfocused)
        })
      )
    if (asked.length === 0) return Effect.fail(unfocused)
    return Effect.raceFirst(
      Effect.raceAll(asked).pipe(Effect.catch(() => Effect.fail(unfocused))),
      promptBlocked(page)
    )
  })

/** The elements that show a document of their own, which the focus can lead into. */
const framingElements: ReadonlyArray<string> = ["iframe", "frame", "object", "embed"]

/**
 * What a native insertion of a single line break is sent: `"\r\n"`, which Chromium's insertion takes as text, where the
 * focus is on an `input`, in the document that has focus, the deepest across frames, the documents an `object` or
 * `embed` shows among them, else `"\n"`. `"\r\n"` too where
 * the focus can't be asked or followed, as during a navigation, which this doesn't wait out: it never submits a form,
 * and the insertion reports what is wrong.
 */
export const insertedLineBreak = (
  runtime: Runtime,
  page: Model.PageEntry,
  id: Diagnostics.OperationId
): Effect.Effect<"\n" | "\r\n"> =>
  Effect.gen(function*() {
    let document = (yield* openState(page, id)).document.id
    let current: Target.NavigableId = page.id
    // Each round goes one frame deeper
    while (true) {
      const round = Effect.gen(function*() {
        const focused = yield* runtime.model.adapter.focusedElement(document, utilityWorld)
        if (Option.isNone(focused)) return "\n" as const
        const { localName, node } = focused.value
        if (localName === "input") return "\r\n" as const
        if (!framingElements.includes(localName)) return "\n" as const
        const frame = yield* runtime.model.adapter.contentFrame(node)
        if (Option.isNone(frame)) return "\r\n" as const
        const next = yield* runtime.model.documentOf(frame.value)
        return Option.isNone(next) ? "\r\n" as const : { document: next.value, frame: frame.value }
      })
      const step = yield* Effect.raceFirst(
        Effect.raceFirst(Effect.asSome(round), navigationPending<Effect.Success<typeof round>>(page, current)),
        promptBlocked(page)
      )
      if (Option.isNone(step)) return "\r\n" as const
      if (typeof step.value === "string") return step.value
      document = step.value.document
      current = step.value.frame
    }
  }).pipe(Effect.orElseSucceed(() => "\r\n" as const))

/**
 * Lightweight stray-document pointer guard arm script. Runs in the document's utility world (or main world where the
 * backend makes no worlds) without installing the full query engine. State lives under
 * `Symbol.for("@usestrider/browser/strayPointerGuard")` as `{ scopes: Map<string, { active, maxDisarmed }> }`,
 * keyed by per-connection/per-page `scope` with a monotonic sequence watermark `maxDisarmed` (O(1) memory per scope,
 * zero eviction) so any out-of-order or delayed `arm(scope, seq)` with `seq <= maxDisarmed` is a no-op and never
 * leaks listeners. A trusted gesture-start event (`pointerdown`, `mousedown`, `touchstart`) triggers `blocked`, so a
 * cross-frame `dragTo` drop's `pointerup` and `mouseup` in the destination document are not blocked. A press is
 * stopped where its `pointerdown` never gets here, as when a page's earlier listener stops it, or another button is
 * held. Once blocked, that event and every remaining guarded event are stopped. As a `witness` it stops nothing, and
 * only notes such an event. Given a `report` function, it also calls it as it first stops or notes a press, with
 * `scope seq saw`, where
 * `saw` is what the disarm script would return, or `!` for a witness.
 */
export const strayPointerGuardArm = `function(scope, seq, witness, report) {
  if (typeof scope !== "string" || typeof seq !== "number" || !Number.isFinite(seq)) return;
  const key = Symbol.for("@usestrider/browser/strayPointerGuard");
  let root = globalThis[key];
  if (!root || !(root.scopes instanceof Map)) {
    root = { scopes: new Map() };
    globalThis[key] = root;
  }
  let state = root.scopes.get(scope);
  if (!state || !(state.active instanceof Map) || typeof state.maxDisarmed !== "number") {
    state = { active: new Map(), maxDisarmed: 0 };
    root.scopes.set(scope, state);
  }
  if (seq <= state.maxDisarmed) return;
  const previous = state.active.get(seq);
  if (previous) {
    previous.remove();
    state.active.delete(seq);
  }
  const GUARDED = [
    "pointerdown",
    "mousedown",
    "pointerup",
    "mouseup",
    "click",
    "dblclick",
    "auxclick",
    "contextmenu",
    "touchstart",
    "touchend"
  ];
  const STARTS = new Set(["pointerdown", "mousedown", "touchstart"]);
  const safe = (text) => String(text).replace(/[\\u0000-\\u001f\\u007f\\s]+/g, "").slice(0, 64);
  // An element is told by its node type, read through the kept Node's getter, not with instanceof, which an element
  // adopted from another window's document would fail
  const kept = globalThis[Symbol.for("@usestrider/browser/constructors")];
  const nodeTypeGetter = Object.getOwnPropertyDescriptor((kept?.Node ?? Node).prototype, "nodeType")?.get;
  const isElement = (value) => {
    try {
      return nodeTypeGetter !== undefined && Reflect.apply(nodeTypeGetter, value, []) === 1;
    } catch {
      return false;
    }
  };
  const describe = (target) => {
    if (!isElement(target)) return "another document";
    const tag = typeof target.localName === "string" ? safe(target.localName) : "";
    let out = tag !== "" ? tag : "element";
    const idAttr = typeof target.getAttribute === "function" ? target.getAttribute("id") : target.id;
    if (typeof idAttr === "string") {
      const elId = safe(idAttr);
      if (elId !== "") out += "#" + elId;
    }
    const classes = target.classList;
    if (classes && typeof classes.length === "number") {
      const count = Math.min(classes.length, 2);
      for (let i = 0; i < count; i++) {
        const raw = typeof classes.item === "function" ? classes.item(i) : classes[i];
        if (typeof raw === "string") {
          const name = safe(raw);
          if (name !== "") out += "." + name;
        }
      }
    }
    if (out.length > 180) out = out.slice(0, 180);
    return out + " (in another document)";
  };
  const listenAll = () => {
    for (const type of GUARDED) window.addEventListener(type, handler, true);
  };
  // document.open() removes the window's listeners. It replaces the document's children too, so this runs before the
  // browser can deliver another event; adding a listener that is still there does nothing
  const replaced = new (kept?.MutationObserver ?? MutationObserver)(listenAll);
  const entry = {
    blocked: null,
    landed: false,
    remove: () => {
      replaced.disconnect();
      for (const type of GUARDED) window.removeEventListener(type, handler, true);
    }
  };
  // Says what the guard saw as it sees it, for a caller whose document may end before the guard can be removed
  const send = (saw) => {
    if (typeof report === "function") report(scope + " " + seq + " " + saw);
  };
  const handler = (event) => {
    if (!event.isTrusted) return;
    // A witness, in a document the gesture is meant for, only notes that a press landed
    if (witness === true) {
      if (STARTS.has(event.type) && !entry.landed) {
        entry.landed = true;
        send("!");
      }
      return;
    }
    if (entry.blocked === null) {
      if (!STARTS.has(event.type)) return;
      const target = typeof event.composedPath === "function" ? event.composedPath()[0] : event.target;
      entry.blocked = describe(target);
      send(entry.blocked);
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  listenAll();
  replaced.observe(document, { childList: true });
  state.active.set(seq, entry);
}`

/**
 * Lightweight stray-document pointer guard disarm script. Advances `maxDisarmed` for `scope` to at least `seq`,
 * removes capture listeners for `seq` and any active entry with `activeSeq <= maxDisarmed`, and returns `seq`'s
 * intercepted element description, `true` where it was a witness that saw a press, or `null`.
 */
export const strayPointerGuardDisarm = `function(scope, seq) {
  if (typeof scope !== "string" || typeof seq !== "number" || !Number.isFinite(seq)) return null;
  const key = Symbol.for("@usestrider/browser/strayPointerGuard");
  let root = globalThis[key];
  if (!root || !(root.scopes instanceof Map)) {
    root = { scopes: new Map() };
    globalThis[key] = root;
  }
  let state = root.scopes.get(scope);
  if (!state || !(state.active instanceof Map) || typeof state.maxDisarmed !== "number") {
    state = { active: new Map(), maxDisarmed: 0 };
    root.scopes.set(scope, state);
  }
  if (seq > state.maxDisarmed) state.maxDisarmed = seq;
  let blocked = null;
  for (const [activeSeq, entry] of Array.from(state.active.entries())) {
    if (activeSeq <= state.maxDisarmed) {
      state.active.delete(activeSeq);
      entry.remove();
      if (activeSeq === seq && typeof entry.blocked === "string") blocked = entry.blocked;
      else if (activeSeq === seq && entry.landed === true) blocked = true;
    }
  }
  return blocked;
}`

const strayBlockedPattern = /^(?:another document|\S{1,200} \(in another document\))$/

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const validateStrayBlocked = (raw: string): Option.Option<string> =>
  !hasControlChar(raw) && strayBlockedPattern.test(raw) ? Option.some(raw) : Option.none()

const isPageWideGone = (error: Adapter.AdapterError | Deadline.Timeout): boolean =>
  !Deadline.isTimeout(error) && error.reason._tag === "Gone" &&
  (error.reason.target._tag === "Page" || error.reason.target._tag === "UserContext" ||
    error.reason.target._tag === "Browser")

const runStrayPointerGuard = (
  runtime: Runtime,
  document: Target.DocumentId,
  functionDeclaration: string,
  scope: string,
  seq: number,
  id: Diagnostics.OperationId,
  witness = false,
  /** The channel an arm reports on (`Adapter.guardReports`). */
  channel?: string
): Effect.Effect<Option.Option<Adapter.RemoteValue>, SendFailure> =>
  Effect.suspend(() => {
    const entry = runtime.model.document(document)
    if (Option.isNone(entry)) return Effect.succeedNone
    const run = Effect.gen(function*() {
      const world = yield* ownWorld(runtime, utilityWorld)
      const realm = yield* runtime.model.adapter.realm(document, world)
      return yield* call(runtime, realm, functionDeclaration, [
        string(scope),
        number(seq),
        ...(channel !== undefined
          ? [boolean(witness), { _tag: "Channel" as const, name: channel }]
          : witness
          ? [boolean(true)]
          : [])
      ])
    })
    return Effect.raceFirst(
      Effect.map(run, (result) => ({ _tag: "Result" as const, result })),
      Effect.as(Deferred.await(entry.value.ended), { _tag: "Ended" as const })
    ).pipe(
      Effect.map((outcome): Option.Option<Adapter.RemoteValue> =>
        outcome._tag === "Result" && outcome.result._tag === "Value"
          ? Option.some(outcome.result.value)
          : Option.none()
      ),
      // Per-document failures on unrelated frames (gone document/realm/frame, sandboxed without scripts,
      // crashed OOP iframe, script exception) never fail a healthy frame's click; Deadline and page closure do.
      Effect.catch((error: Adapter.AdapterError | Deadline.Timeout) => {
        if (Deadline.isTimeout(error) || isPageWideGone(error)) {
          return Effect.fail(fromAdapter(error, id, runtime.backend))
        }
        return Effect.succeedNone
      })
    )
  })

/**
 * Arms a lightweight capture-phase pointer guard in an unrelated live document (`document`), running in
 * `ownWorld(runtime, utilityWorld)` without installing the full query engine.
 */
export const armStrayPointerGuard = (
  runtime: Runtime,
  document: Target.DocumentId,
  scope: string,
  seq: number,
  id: Diagnostics.OperationId,
  /** For a document the gesture is meant for: stop nothing, and note a press that lands. */
  witness = false
): Effect.Effect<void, SendFailure> =>
  Effect.asVoid(runStrayPointerGuard(
    runtime,
    document,
    strayPointerGuardArm,
    scope,
    seq,
    id,
    witness,
    runtime.model.adapter.guardReports
  ))

/** What a stray guard saw: a press it stopped, or, as a witness, one that landed where it was meant to. */
export type StrayVerdict =
  | { readonly _tag: "Blocked"; readonly by: string }
  | { readonly _tag: "Landed" }

/** A stopped press as a guard says it, the element's description, checked. */
const blockedVerdict = (saw: string): Option.Option<StrayVerdict> =>
  Option.map(validateStrayBlocked(saw), (by) => ({ _tag: "Blocked", by }))

/**
 * What a guard's report says it saw (`Adapter.guardReports`), checked as a removal's answer is. `None` for the target's
 * guard's report, which starts with `=`, as no element's description does.
 */
export const reportedStrayVerdict = (saw: string): Option.Option<StrayVerdict> => {
  if (saw === "!") return Option.some({ _tag: "Landed" })
  return saw.startsWith("=") ? Option.none() : blockedVerdict(saw)
}

/**
 * What the report of the target's guard says it decided (`Adapter.guardReports`): `=`, then the element that stopped
 * the press, if one did; any text, as the removal's answer takes. `None` for another document's guard's report.
 */
export const reportedTargetVerdict = (saw: string): Option.Option<{ readonly blocked: string | null }> =>
  saw.startsWith("=") ? Option.some({ blocked: saw.slice(1) || null }) : Option.none()

/**
 * Removes the lightweight stray-document pointer guard `(scope, seq)` from `document` and returns what it saw, with
 * a validated description of the intercepted element, or `None` when it saw no press.
 */
export const disarmStrayPointerGuard = (
  runtime: Runtime,
  document: Target.DocumentId,
  scope: string,
  seq: number,
  id: Diagnostics.OperationId
): Effect.Effect<Option.Option<StrayVerdict>, SendFailure> =>
  Effect.map(
    runStrayPointerGuard(runtime, document, strayPointerGuardDisarm, scope, seq, id),
    (value): Option.Option<StrayVerdict> => {
      if (Option.isNone(value)) return Option.none()
      if (value.value.type === "boolean" && value.value.value === true) return Option.some({ _tag: "Landed" })
      if (value.value.type !== "string") return Option.none()
      return blockedVerdict(value.value.value)
    }
  )

/**
 * Idempotent engine cleanup in its original document, including while a dialog is open. Unlike a read, release
 * must remain queued until the document can execute it. Run apart in an owning scope; never wait for it in a
 * caller's uninterruptible finalizer. A gone document needs no release, and a document whose realm is destroyed
 * counts as released once the model ends it, within the cleanup's deadline.
 */
export const releaseInDocument = (
  runtime: Runtime,
  document: Target.DocumentId,
  request: Extract<
    Engine.Request,
    { readonly op: "validationStop" | "fillDisarm" | "insertionRead" | "expectStop" | "unwatch" | "disarm" }
  >,
  id: Diagnostics.OperationId
): Effect.Effect<void, SendFailure> =>
  Effect.suspend(() => {
    const entry = runtime.model.document(document)
    if (Option.isNone(entry)) return Effect.void
    let gone = false
    return Effect.raceFirst(
      Effect.map(
        callInDocument(
          runtime,
          document,
          Engine.run,
          JSON.stringify(request),
          id,
          undefined,
          true,
          engineRealm(runtime, document),
          () => {
            gone = true
          }
        ),
        (value) => ({ _tag: "Value" as const, value })
      ),
      Effect.as(Deferred.await(entry.value.ended), { _tag: "Ended" as const })
    ).pipe(
      Effect.flatMap((settled) =>
        Effect.gen(function*() {
          if (settled._tag === "Ended") return
          const value = settled.value
          if (request.op !== "fillDisarm" || Option.isNone(runtime.model.document(document))) return
          if (
            Option.isSome(value) && value.value.type === "string" &&
            (yield* decode(value.value.value))._tag === "FillGuard"
          ) {
            return
          }
          // A destroyed realm took the guard's listeners with it once the document ends. Wait for the model to say
          // so, until the cleanup's deadline; a document that is still live then has not confirmed anything.
          if (gone) {
            const { at } = yield* Operation.budget
            const ended = yield* Deferred.await(entry.value.ended).pipe(BrowserClock.until(at))
            if (Option.isSome(ended)) return
          }
          return yield* Effect.die("The live document did not confirm removal of its native insertion guard")
        })
      )
    )
  })

/** The one match, by its node binding and where it is, or the engine's answer for why there is none. */
export type Found =
  | { readonly _tag: "Found"; readonly node: Adapter.NodeBinding; readonly routed: Routed }
  | { readonly _tag: "Response"; readonly response: Engine.Response; readonly routed: Routed }

/**
 * Looks up `steps` directly in `document` without re-walking ancestor frames or waiting on navigations,
 * raced against `promptBlocked`. Returns `None` when the document has ended or its realm went.
 */
export const elementInDocument = (
  runtime: Runtime,
  page: Model.PageEntry,
  document: Target.DocumentId,
  steps: ReadonlyArray<Engine.Step>,
  id: Diagnostics.OperationId,
  /** The iframes entered on the way to `document`, whose visibility its lookup judges by. */
  hops: ReadonlyArray<Hop> | undefined
): Effect.Effect<Option.Option<Element>, SendFailure> =>
  Effect.raceFirst(
    Effect.suspend(() =>
      Option.isSome(runtime.model.document(document))
        ? elementIn(runtime, document, steps, null, id, hops)
        : Effect.succeedNone
    ),
    promptBlocked(page)
  )

const elementImpl = (
  runtime: Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  control: boolean,
  waitForNavigation: boolean
): Effect.Effect<Found | Navigating, SendFailure> =>
  Effect.raceFirst(
    routingOrNavigating<Found>(
      runtime,
      page,
      steps,
      false,
      id,
      at,
      (route, last): Effect.Effect<Found | Navigating | Again, SendFailure> => {
        if (route._tag === "Answer") {
          return Effect.succeed({ _tag: "Response", response: route.response, routed: route.routed })
        }
        if (route._tag === "Missing") {
          return Effect.succeed({ _tag: "Response", response: { _tag: "NoMatch" }, routed: route.routed })
        }
        const stale = replaced(route.routed.document, last)
        if (Option.isSome(stale)) {
          return Effect.succeed({ _tag: "Response", response: stale.value, routed: route.routed })
        }
        const targetFrame = route.routed.hops.at(-1)?.frame ?? page.id
        if (!waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
          return Effect.succeed({ _tag: "Navigating" as const, frame: targetFrame })
        }
        let gone: ReportedGone | undefined
        return Effect.raceFirst(
          Effect.map(
            elementIn(
              runtime,
              route.routed.document,
              last,
              null,
              id,
              route.routed.hops,
              control,
              (reported) => gone = reported
            ),
            (value) => ({ _tag: "Element" as const, value, gone })
          ),
          Effect.as(navigationPending(page, targetFrame), { _tag: "Navigating" as const })
        ).pipe(
          Effect.flatMap((outcome): Effect.Effect<Found | Navigating | Again, SendFailure> => {
            if (outcome._tag === "Navigating") {
              return waitForNavigation
                ? Effect.succeed(new Again())
                : Effect.succeed<Found | Navigating>({ _tag: "Navigating", frame: targetFrame })
            }
            return Option.match(outcome.value, {
              onNone: () =>
                !waitForNavigation && pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined
                  ? Effect.succeed<Found | Navigating>({ _tag: "Navigating", frame: targetFrame })
                  : Effect.succeed(new Again(outcome.gone)),
              onSome: (found) =>
                found._tag === "Found"
                  // A child document can commit while the utility realm is installed: the binding then names the
                  // new document, which is the one the node lives in. The frames' parent hops still hold.
                  ? Effect.succeed<Found>({
                    ...found,
                    routed: found.node.document === route.routed.document
                      ? route.routed
                      : { ...route.routed, document: found.node.document }
                  })
                  // No binding names a document, so the one routed to is the one whose realm ran the lookup: a realm
                  // acquired for a document is that document's, or fails and the lookup routes again.
                  : Effect.succeed<Found>({ ...found, routed: route.routed })
            })
          })
        )
      },
      waitForNavigation
    ),
    promptBlocked(page)
  )

/**
 * The one match of `steps`, now, by value from the engine, so its node binding comes with it: what the adapter's
 * `setInputFiles` takes, and what `Locator.evaluate` passes.
 */
export const element = (
  runtime: Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  /** Answer the control the element stands for, as a form action acts on: a label's control. */
  control = false
): Effect.Effect<Found, SendFailure> =>
  Effect.flatMap(
    elementImpl(runtime, page, steps, id, at, control, true),
    (result) =>
      result._tag === "Navigating"
        ? Effect.die(new Error("element waited for navigation yet returned Navigating"))
        : Effect.succeed(result)
  )

/**
 * The one match of `steps` without waiting for pending navigations; returns `Navigating` immediately so a caller
 * holding the page's input permit can release it before waiting.
 */
export const elementOrNavigating = (
  runtime: Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant,
  control = false
): Effect.Effect<Found | Navigating, SendFailure> => elementImpl(runtime, page, steps, id, at, control, false)

type FoundElements =
  | { readonly _tag: "Found"; readonly nodes: ReadonlyArray<Adapter.NodeBinding>; readonly routed: Routed }
  | { readonly _tag: "Response"; readonly response: Engine.Response; readonly routed: Routed }

/** All matches resolved together in the final document; node bindings carry no retained array handle. */
export const elements = (
  runtime: Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  id: Diagnostics.OperationId,
  at: MonotonicInstant.MonotonicInstant
): Effect.Effect<
  FoundElements,
  SendFailure
> =>
  Effect.raceFirst(
    routing(
      runtime,
      page,
      steps,
      false,
      id,
      at,
      Effect.fnUntraced(
        function*(
          route: Route,
          last: ReadonlyArray<Engine.Step>
        ): Effect.fn.Return<FoundElements | Again, SendFailure> {
          const routed = route.routed
          if (route._tag === "Answer") {
            return { _tag: "Response" as const, response: route.response, routed }
          }
          if (route._tag === "Missing") {
            return { _tag: "Found" as const, nodes: [], routed }
          }
          const stale = replaced(routed.document, last)
          if (Option.isSome(stale)) return { _tag: "Response" as const, response: stale.value, routed }
          const targetFrame = routed.hops.at(-1)?.frame ?? page.id
          let gone: ReportedGone | undefined
          const result = yield* Effect.raceFirst(
            callInDocument(
              runtime,
              routed.document,
              Engine.element,
              JSON.stringify({ steps: last, all: true, ...frameShown(routed.hops) }),
              id,
              true,
              true,
              engineRealm(runtime, routed.document),
              (reported) => gone = reported,
              false,
              false,
              false
            ).pipe(Effect.map(Option.match({ onNone: () => new Again(gone), onSome: (value) => value }))),
            Effect.as(navigationPending(page, targetFrame), new Again())
          )
          if (result instanceof Again) return result
          const value = result
          if (value.type === "string") {
            return { _tag: "Response" as const, response: yield* decode(value.value), routed }
          }
          if (value.type !== "array" || value.value === undefined) {
            return yield* Effect.die(new Error("The engine's matches came back without an array"))
          }
          const nodes: Array<Adapter.NodeBinding> = []
          for (const member of value.value) {
            if (member.type !== "node" || member.node === undefined) {
              return yield* Effect.die(new Error("The engine's match came back without a node binding"))
            }
            nodes.push(member.node)
          }
          // As in `element`: the bindings' document is authoritative when a commit straddled the lookup.
          const first = nodes[0]
          return {
            _tag: "Found" as const,
            nodes,
            routed: first === undefined || first.document === routed.document
              ? routed
              : { ...routed, document: first.document }
          }
        }
      )
    ),
    promptBlocked(page)
  )

/** Waits for a page to end, as a failure: raced against an operation, it ends the operation with `TargetGone`. */
export const pageEnded = (page: Model.PageEntry) =>
  Effect.flatMap(
    Deferred.await(page.closed),
    (reason) =>
      Effect.flatMap(Operation.currentDiagnostics, (diagnostics) =>
        Effect.fail(new Target.TargetGone({ target: { _tag: "Page", id: page.id }, reason, diagnostics })))
  )

/**
 * An action's calls that may change its page: the one in flight, which the page's end waits for (`pageEndedAfter`),
 * and the last input call's outcome.
 */
export interface InputInFlight {
  /**
   * Runs an input call, marking it in flight until it settles. It succeeds with whether its input was taken:
   * `false` for an insertion stopped before any text went in. `more` says the action has more input to send after
   * it, so its success doesn't deliver the action's input.
   */
  readonly track: <E, R>(effect: Effect.Effect<boolean, E, R>, more: boolean) => Effect.Effect<void, E, R>
  /**
   * Runs a call that applies the action in the page and sends no input, marking it in flight until it settles. Its
   * own answer says whether the action happened, so it leaves `delivered` as it was.
   */
  readonly during: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly settled: Effect.Effect<void>
  /** The page never saw the last call's input: a guard stopped it. */
  readonly stopped: () => void
  /**
   * Whether the browser took the action's input: its last call took it, with no more to send. An earlier call's
   * success says nothing of a later one. `undefined` when the action made no input call.
   */
  readonly delivered: () => boolean | undefined
}

export const inputInFlight = (): InputInFlight => {
  let current: Deferred.Deferred<void> | undefined
  let delivered: boolean | undefined
  const during = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const settled = Deferred.makeUnsafe<void>()
      current = settled
      return Effect.ensuring(
        effect,
        Effect.suspend(() => {
          if (current === settled) current = undefined
          return Deferred.succeed(settled, undefined)
        })
      )
    })
  return {
    during,
    delivered: () => delivered,
    stopped: () => {
      if (delivered !== undefined) delivered = false
    },
    track: (effect, more) =>
      Effect.suspend(() => {
        delivered = false
        return during(Effect.map(effect, (taken) => {
          delivered = taken && !more
        }))
      }),
    settled: Effect.suspend(() => current === undefined ? Effect.void : Deferred.await(current))
  }
}

/**
 * The page's end, as `pageEnded`, for an action that may close its own page: once its call in flight, if any, has
 * settled, so that call answers whether the browser took the input, or the page the change, before the page went.
 */
export const pageEndedAfter = (page: Model.PageEntry, input: InputInFlight) =>
  Deferred.await(page.closed).pipe(Effect.andThen(input.settled), Effect.andThen(pageEnded(page)))

/**
 * An action's own page ending once the browser took all of the action's input, as `delivered` says, which completes
 * the action: its input may have closed the page, and what it would read after is gone with it. Any other failure
 * stays the action's, as does the page's end before the browser took the input.
 */
export const completesOnOwnClose =
  (page: Model.PageEntry, delivered: () => boolean) =>
  <E, R>(effect: Effect.Effect<void, E, R>): Effect.Effect<void, E, R> =>
    Effect.catchIf(
      effect,
      (failure) =>
        Target.isTargetGone(failure) && failure.target._tag === "Page" && failure.target.id === page.id && delivered(),
      () => Effect.void
    )
