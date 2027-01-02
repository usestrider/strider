/**
 * The fold (CONCEPTS.md §2): the only writer of the model. The adapter's facts and the caller's commands are one
 * ordered stream: each input is applied in full, one at a time, in the order it arrived, with the model's context.
 * A fact is the adapter's sink, so it is folded in receive order, before the adapter publishes the event; a
 * command is how a caller's setting reaches the model, such as a handler's registration, so it is ordered against
 * the facts: a dialog folded after a registration returned is that handler's to decide.
 *
 * A step never waits on the browser or on a caller, so the stream never stalls: what a decision needs from the
 * browser happens apart (`obligations.ts`, `ownership.ts`), and comes back as a command for what it writes.
 *
 * Each entity's state is a `SubscriptionRef` only the fold holds; the entity carries its read side
 * (`readable.ts`). The fold's tables, which find an entity by id, are its own, and its indexes of requests and
 * navigations are bounded (`networkIndex.ts`).
 */
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Dialog from "../Dialog.ts"
import type * as Download from "../Download.ts"
import type * as NetworkConnection from "../NetworkConnection.ts"
import type * as NetworkRequest from "../NetworkRequest.ts"
import type * as NetworkResponse from "../NetworkResponse.ts"
import type * as PageLifecycle from "../PageLifecycle.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import * as Target from "../Target.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"
import * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as ConsoleArguments from "./consoleArguments.ts"
import * as Events from "./events.ts"
import * as Execution from "./execution.ts"
import * as Input from "./input.ts"
import type * as Model from "./model.ts"
import * as Navigated from "./navigated.ts"
import * as NetworkIndex from "./networkIndex.ts"
import type * as Obligations from "./obligations.ts"
import * as Readable from "./readable.ts"
import type * as Redaction from "./redaction.ts"
import * as Urls from "./urls.ts"

/** The most navigations remembered at once: a page's own navigations nobody waits for are dropped oldest first. */
const maxNavigations = 256

/** The most navigation responses remembered at once. */
const maxResponses = 256

/**
 * The most request hops remembered at once, for responses to find their request and bodies their end: finished
 * hops are dropped first, oldest first.
 */
export const maxHops = 1000

/** Events retained per kind and target when a context sets no `eventLog` (UserContext.Options.eventLog). */
const defaultEventLog = 100

/** A context's settings until the library sets them: none of its policies, as for a context it didn't create. */
const defaultSettings: Model.ContextSettings = {
  owned: false,
  reclaimable: false,
  policy: Option.none(),
  eventLog: defaultEventLog,
  keyboardLayout: "us",
  testIdAttribute: "data-testid",
  baseURL: undefined
}

/** How a target's end ends its event streams: normally when it was closed, or with `TargetGone` otherwise. */
const endOf = (reason: Target.CloseReason): Events.End => ({
  normal: reason._tag === "PageClosed" || reason._tag === "UserContextRemoved" ||
    reason._tag === "NetworkConnectionClosed" || reason._tag === "NetworkConnectionFailed" ||
    reason._tag === "NetworkConnectionUnobserved",
  reason
})

/** A URL a popup reports before it navigates, which says nothing about where it was opened to. */
const placeholder = (url: string) => url === "" || url === "about:blank"

const workerKinds = { Dedicated: "dedicated", Shared: "shared", Service: "service" } as const

const nobody: Model.Owner = { page: Option.none(), context: Option.none() }

/** The fold, as the model and the deciders use it. */
export interface Fold {
  /** The adapter's sink: folds a fact, and returns once it is applied. */
  readonly sink: Adapter.Sink
  /** Obligations as they open, with who decides each, for the deciders (`obligations.ts`). */
  readonly obligations: Queue.Dequeue<Obligations.Obligation>

  // Reads
  readonly pages: Readable.Readable<ReadonlyArray<Model.PageEntry>>
  readonly contexts: Readable.Readable<ReadonlyArray<Model.ContextEntry>>
  /** Announces the contexts again, unchanged, for a reader whose view of them has changed. */
  readonly touchContexts: Effect.Effect<void>
  readonly page: (id: Target.NavigableId) => Option.Option<Model.PageEntry>
  readonly document: (id: Target.DocumentId) => Option.Option<Model.DocumentEntry>
  readonly documentOf: (navigable: Target.NavigableId) => Effect.Effect<Option.Option<Target.DocumentId>>
  readonly realmStamp: () => number
  readonly response: (hop: NetworkRequest.HopId) => Option.Option<NetworkResponse.NetworkResponse>
  readonly hop: (hop: NetworkRequest.HopId) => Option.Option<Model.HopEntry>
  /** See `Model.Model["issuedHop"]`. */
  readonly issuedHop: (hop: NetworkRequest.HopId) => Option.Option<Deferred.Deferred<Model.IssuedHop>>
  /** See `Model.Model["handedOut"]`. */
  readonly handedOut: (request: NetworkRequest.NetworkRequest) => void
  /** See `Model.Model["observedHop"]`. */
  readonly observedHop: (request: NetworkRequest.NetworkRequest) => Option.Option<Model.HopEntry>
  /**
   * Keeps the body a route fulfills a hop with, or forgets it when the decision wasn't applied: on the hop, or until
   * its request event comes.
   */
  readonly fulfilled: (hop: NetworkRequest.HopId, fulfillment: Option.Option<Adapter.Fulfillment>) => void
  readonly lost: Deferred.Deferred<void>

  // Commands
  readonly context: (id: UserContext.Id, isDefault: boolean, created?: boolean) => Effect.Effect<Model.ContextEntry>
  readonly configure: (context: Model.ContextEntry, settings: Model.ContextSettings) => Effect.Effect<void>
  readonly observeStorageSources: (
    context: Model.ContextEntry,
    observe: (origins: ReadonlyArray<string>, cookieOnly?: boolean, page?: Model.PageEntry) => void
  ) => Effect.Effect<void, never, Scope.Scope>
  readonly navigation: (id: PageNavigation.Id) => Effect.Effect<Model.NavigationEntry>
  readonly forget: (id: PageNavigation.Id) => Effect.Effect<void>
  readonly progress: (id: PageNavigation.Id) => Option.Option<Model.NavigationProgress>
  readonly latestNavigation: (navigable: Target.NavigableId) => Option.Option<PageNavigation.Id>
  readonly reportedNavigations: (navigable: Target.NavigableId) => ReadonlyArray<Model.ReportedNavigation>
  readonly reportedSequence: () => number
  readonly navigationCommand: (navigable: Target.NavigableId) => Model.NavigationCommand
  /**
   * Marks the route being asked about a paused request, or none between routes: what a timeout of the navigation it
   * belongs to names.
   */
  readonly routeAsked: (obligation: Adapter.ObligationId, route: Option.Option<Redaction.RoutePattern>) => void
  /** Marks a paused request decided, or ended undecided: its navigation is no longer paused. */
  readonly requestDecided: (obligation: Adapter.ObligationId) => void
  /**
   * Marks a paused request decided, by the route `by` names or else by the default, while the browser applies the
   * decision: its navigation stays paused until the decision is sent or the browser ends the pause.
   */
  readonly pauseDecided: (
    obligation: Adapter.ObligationId,
    route: Option.Option<Redaction.RoutePattern>,
    decided: "route" | "default"
  ) => void
  readonly guardVerdict: (token: string) => Effect.Effect<Deferred.Deferred<string | null>>
  readonly guardReports: (token: string) => Effect.Effect<ReadonlyArray<string>>
  readonly forgetGuard: (token: string) => Effect.Effect<void>
  readonly register: <K extends "promptHandlers" | "chooserHandlers">(
    page: Model.PageEntry,
    key: K,
    handler: Model.PageState[K][number]
  ) => Effect.Effect<void, never, Scope.Scope>
  readonly route: (
    owner: Model.PageEntry | Model.ContextEntry,
    route: Model.RouteEntry
  ) => Effect.Effect<void, never, Scope.Scope>
  readonly grant: (context: Model.ContextEntry, grant: Model.GrantEntry) => Effect.Effect<void, never, Scope.Scope>
  /**
   * Gives a page its owner, and passes it on to the live popups the page opened that have none, and theirs, adding
   * their releases to that scope as at a popup's addition.
   */
  readonly own: (page: Model.PageEntry, scope: Scope.Scope) => Effect.Effect<void>
  /** Gives a page its owner and nothing else: a transfer moves each of its pages itself. */
  readonly reown: (page: Model.PageEntry, scope: Scope.Scope) => Effect.Effect<void>
  /** A handler's stay at the page's `beforeunload` prompt, which the browser accepted. */
  readonly stayed: (page: Model.PageEntry) => Effect.Effect<void>
  /** The page's open prompt, which nothing will decide: operations on the page fail with `PromptBlocking`. */
  readonly undecided: (page: Model.PageEntry, prompt: Model.PromptEvent) => Effect.Effect<void>
  /**
   * Records on a hop the request as a route's changes sent it, once the browser took them; on a hop whose request
   * event hasn't come yet, the hop the event makes.
   */
  readonly continued: (hop: NetworkRequest.HopId, request: Model.ContinuedRequest) => Effect.Effect<void>
  /** Publishes a decision a policy or the default made, on the page's and the context's channels. */
  readonly autoResolved: (owner: Model.Owner, event: Model.AutoResolutionEvent) => Effect.Effect<void>
  /** Publishes a handler's decision for a dialog, which the browser applied, on the page's channel. */
  readonly handledPrompt: (page: Model.PageEntry, event: Model.HandledPromptEvent) => Effect.Effect<void>
  /**
   * Records who is deciding an open dialog, before the decision is sent, so its close names them; `undefined` when
   * nothing will, so a close names something outside Strider.
   */
  readonly deciding: (prompt: Dialog.PromptId, decider: Model.DialogDecider | undefined) => Effect.Effect<void>
  /**
   * Ends everything the browser held, with `reason`: when its connection is lost, or once it has closed. Does
   * nothing once something has ended it.
   */
  readonly loseConnection: (reason: Target.CloseReason) => Effect.Effect<void>
  /** Folds a page script's report of a connection, attributed through its realm (`Model.reportConnection`). */
  readonly reportConnection: (realm: Target.RealmId, fact: Model.ScriptConnectionFact) => Effect.Effect<void>
  /** The page a realm belongs to, a worker's too, while the realm lasts (`Model.realmPage`). */
  readonly realmPage: (realm: Target.RealmId) => Option.Option<Model.PageEntry>
}

/** One input: a step of the fold, and who waits for it to be applied. */
interface Input {
  readonly step: Effect.Effect<unknown>
  readonly done: Deferred.Deferred<unknown>
}

/** A navigation's progress as the fold keeps it: the request hop its stages are of, and the stages, updated in place. */
type Progress = { -readonly [K in keyof Model.NavigationProgress]: Model.NavigationProgress[K] } & {
  /** The navigable it runs in, with which it is dropped. */
  readonly navigable: Target.NavigableId
  hop: NetworkRequest.HopId | undefined
  /** The obligation its request is paused by, which alone can end the pause. */
  pausedBy: Adapter.ObligationId | undefined
}

/**
 * What a navigation's end left in its frame, by its outcome: a new document, its own document (a same-document
 * navigation), an error page, or none. A commit seen before the end counts.
 */
const endedWith = (
  outcome: Adapter.NavigationOutcome,
  before: Model.NavigationProgress["ended"]
): NonNullable<Model.NavigationProgress["ended"]>["document"] => {
  switch (outcome._tag) {
    case "Committed":
    case "Restored":
    case "Activated":
      return "new"
    case "SameDocument":
      return "same"
    case "Failed":
      return Option.isSome(outcome.errorDocument) ? "error" : before?.document ?? "none"
    default:
      return before?.document ?? "none"
  }
}

/** How many navigables the fold keeps the navigation reports of, the oldest dropped past it. */
const maxNavigables = 1024

/** What a navigable reported of its navigations, and sent of this connection's navigation commands. */
interface Reports {
  /** The navigation it most recently reported first, and the one before. */
  latest: Model.ReportedNavigation | undefined
  previous: Model.ReportedNavigation | undefined
  /** The navigations it reported, the oldest dropped past the bound, so a later report doesn't count them again. */
  readonly seen: Set<PageNavigation.Id>
  /** This connection's navigation commands in it with no reply yet, and how many it has sent. */
  readonly commands: Set<{ first: PageNavigation.Id | undefined }>
  inFlight: number
  sent: number
}

export const make = Effect.fnUntraced(function*(options: {
  /** Releases a popup its opener's owner releases (`ownership.ts`). */
  readonly release: (page: Model.PageEntry, by: Scope.Scope) => Effect.Effect<void>
  /** Starts the work of a restore from the back/forward cache (`restoration.ts`), without waiting for it. */
  readonly restored?: ((page: Model.PageEntry, document: Model.DocumentEntry) => Effect.Effect<void>) | undefined
  /** The browser's console arguments kept for subscriptions to calls (`consoleArguments.ts`); a fresh table if absent. */
  readonly consoleArguments?: ConsoleArguments.Table | undefined
}) {
  const consoleArguments = options.consoleArguments ?? ConsoleArguments.make()
  const modelScope = yield* Effect.scope
  const clock = yield* BrowserClock.CurrentClock

  // ── The stream ──

  // Every step runs with the model's context in place of its caller's, whoever applies it: what it forks carries no
  // caller's operation, deadline or span
  const context = yield* Effect.context<never>()
  const inbox: Array<Input> = []
  let busy = false
  /** Applies what arrived while a step ran, in arrival order; idle once there is nothing left. */
  const drain: Effect.Effect<void> = Effect.suspend(() => {
    const next = inbox.shift()
    if (next === undefined) {
      busy = false
      return Effect.void
    }
    return Effect.exit(Effect.updateContext(next.step, (_: Context.Context<never>) => context)).pipe(
      Effect.flatMap((exit) => Deferred.done(next.done, exit)),
      Effect.andThen(drain)
    )
  })
  /**
   * Applies a step in its turn and returns once it is applied. An input that finds the fold idle is applied at once,
   * on its caller's fiber, and then whatever arrived meanwhile; one that finds a step running waits in the inbox
   * for the fiber applying it. So a protocol event's facts, which the adapter delivers back to back, are applied
   * back to back, and no reader sees half of one.
   */
  const apply = <A>(step: Effect.Effect<A>): Effect.Effect<A> =>
    Effect.suspend((): Effect.Effect<A> => {
      if (busy) {
        const done = Deferred.makeUnsafe<A>()
        inbox.push({ step, done: done as Deferred.Deferred<unknown> })
        return Deferred.await(done)
      }
      busy = true
      return Effect.uninterruptible(
        Effect.flatMap(
          Effect.exit(Effect.updateContext(step, (_: Context.Context<never>) => context)),
          (exit) => Effect.as(drain, exit)
        )
      ).pipe(Effect.flatten)
    })

  // ── State: the refs behind every entity's `Readable`, which only the fold holds ──

  const refs = new WeakMap<Readable.Readable<any>, SubscriptionRef.SubscriptionRef<any>>()
  const cell = <S>(initial: S) =>
    Effect.map(SubscriptionRef.make(initial), (ref) => {
      const readable = Readable.of(ref)
      refs.set(readable, ref)
      return readable
    })
  const update = <S>(state: Readable.Readable<S>, f: (state: S) => S) =>
    SubscriptionRef.update(refs.get(state) as SubscriptionRef.SubscriptionRef<S>, f)

  const contexts = new Map<UserContext.Id, Model.ContextEntry>()
  const pages = new Map<Target.NavigableId, Model.PageEntry>()
  // Every page of the browser, in the order they were added
  const pageList = yield* cell<ReadonlyArray<Model.PageEntry>>([])
  // Every context of the browser, in the order they were added
  const contextList = yield* cell<ReadonlyArray<Model.ContextEntry>>([])
  // Frames, by the page they belong to
  const frames = new Map<Target.NavigableId, Model.PageEntry>()
  // The popups whose opener the backend named before the model had it, by the opener's id: an attached browser can
  // list a popup before the page or frame that opened it
  const awaitingOpener = new Map<Target.NavigableId, Set<Model.PageEntry>>()
  // The pages a page opened as popups, which are owned with their opener and reported on its popups; not the pages
  // an attached browser already had, which name an opener too
  const opened = new WeakSet<Model.PageEntry>()
  // Crashed pages, by their id and their frames' ids, until their context ends: a popup the backend adds after its
  // opener crashed still names it, and a crashed opener is given until its context ends
  const crashed = new Map<Target.NavigableId, Model.PageEntry>()
  // The page that opened a popup, by the opener id the backend gave: a live page, the page of a live frame, or a
  // crashed page whose context lives
  const openerOf = (id: Target.NavigableId) => pages.get(id) ?? frames.get(id) ?? crashed.get(id)
  const documents = new Map<Target.DocumentId, Model.DocumentEntry>()
  let realmStamp = 0
  /** Says a window realm of `id` came or went, to who waits on a document that was reported gone. */
  const stampRealms = (id: Target.DocumentId | undefined) =>
    Effect.suspend(() => {
      const document = id === undefined ? undefined : documents.get(id)
      if (document === undefined) return Effect.void
      const realms = ++realmStamp
      return update(document.state, (state) => ({ ...state, realms }))
    })
  const navigations = NetworkIndex.bounded<PageNavigation.Id, Model.NavigationEntry>(maxNavigations)
  // A page's navigations and its frames', from their start to their end: where they went, for the event
  const started = NetworkIndex.bounded<
    PageNavigation.Id,
    {
      readonly navigation: PageNavigation.Id
      readonly page: Model.PageEntry
      readonly frame: Target.NavigableId
      readonly url: Url.Url
    }
  >(maxNavigations)
  // The page of each navigation in a page's `navigating`, until it ends: kept apart from `started`, which forgets
  // the oldest starts past its bound while their navigations may still be under way
  const navigatingPages = new Map<PageNavigation.Id, Model.PageEntry>()
  // Failed loads whose error page is still awaited: they stay in `navigating` past their end
  const awaitingErrorPage = new Set<PageNavigation.Id>()
  // A removed frame's navigations, and a closed page's, end with it, with no NavigationEnded of their own
  const forgetNavigations = (page: Model.PageEntry, gone: (frame: Target.NavigableId) => boolean) => {
    for (const each of started.values()) {
      if (each.page === page && gone(each.frame)) started.delete(each.navigation)
    }
    for (const each of page.state.getUnsafe().navigating) {
      if (gone(each.frame)) {
        navigatingPages.delete(each.navigation)
        awaitingErrorPage.delete(each.navigation)
      }
    }
  }
  // The navigation of each navigation request, and the navigable it runs in, until its response or its end
  const navigationHops = NetworkIndex.bounded<
    NetworkRequest.HopId,
    { readonly navigation: PageNavigation.Id; readonly navigable: Target.NavigableId }
  >(maxHops)
  // How far each navigation got, by id, until it is forgotten or its navigable goes: kept apart from `navigations`,
  // whose entries a caller waits on. A navigation something still reads is held apart from the bound, so other
  // pages' navigations can't push out what it reached: one a caller waits on (`navigation` until `forget`), and the
  // first reported in a navigable while a navigation command there is in flight, until the command ends. Each reader
  // holds it once, so one leaving keeps it for the others: the holds are as many as the commands in flight and the
  // callers waiting, and the last release returns it to the bounded indexes
  const progress = NetworkIndex.bounded<PageNavigation.Id, Progress>(maxNavigations)
  // How many callers wait on each navigation, each holding it once
  const awaited = new Map<PageNavigation.Id, number>()
  const holds = new Map<PageNavigation.Id, number>()
  const pinned = new Map<PageNavigation.Id, Progress>()
  const progressGet = (id: PageNavigation.Id): Option.Option<Progress> => {
    const kept = pinned.get(id)
    return kept !== undefined ? Option.some(kept) : progress.get(id)
  }
  const progressOf = (id: PageNavigation.Id, navigable: Target.NavigableId): Progress => {
    const found = progressGet(id)
    if (Option.isSome(found)) return found.value
    const made: Progress = {
      navigable,
      hop: undefined,
      pausedBy: undefined,
      started: Option.none(),
      request: Option.none(),
      paused: Option.none(),
      status: Option.none()
    }
    if (holds.has(id)) pinned.set(id, made)
    else progress.set(id, made)
    return made
  }
  // The outcome entries of held navigations, apart from `navigations`' bound
  const heldEntries = new Map<PageNavigation.Id, Model.NavigationEntry>()
  // A hold keeps everything a reader of the navigation reads: its progress, and its outcome's entry
  const hold = (id: PageNavigation.Id) => {
    holds.set(id, (holds.get(id) ?? 0) + 1)
    const found = progress.get(id)
    if (Option.isSome(found)) {
      progress.delete(id)
      pinned.set(id, found.value)
    }
    const entry = navigations.get(id)
    if (Option.isSome(entry)) {
      navigations.delete(id)
      heldEntries.set(id, entry.value)
    }
  }
  const release = (id: PageNavigation.Id) => {
    const left = (holds.get(id) ?? 0) - 1
    if (left > 0) return void holds.set(id, left)
    holds.delete(id)
    const kept = pinned.get(id)
    pinned.delete(id)
    if (kept !== undefined) progress.set(id, kept)
    const entry = heldEntries.get(id)
    heldEntries.delete(id)
    if (entry !== undefined) navigations.set(id, entry)
  }
  // What each navigable has reported of its navigations and sent of this connection's navigation commands, until it
  // goes: how a navigation whose id isn't known yet, as while its command is unanswered, can be found. A navigation
  // counts once, at its first report: its start, or a request or pause of one not seen before
  let reportedSequence = 0
  const reportsIn = new Map<Target.NavigableId, Reports>()
  // Whether the fold still has the navigable: nothing is recorded for one that went, which a late hop can't revive
  const known = (navigable: Target.NavigableId) =>
    pages.has(navigable) || frames.has(navigable) || heldPages.has(navigable)
  const reportsOf = (navigable: Target.NavigableId): Reports => {
    const found = reportsIn.get(navigable)
    if (found !== undefined) return found
    const made: Reports = {
      latest: undefined,
      previous: undefined,
      seen: new Set(),
      commands: new Set(),
      inFlight: 0,
      sent: 0
    }
    reportsIn.set(navigable, made)
    return made
  }
  // Past the bound, the oldest navigables go first, until it is within it again, but never one with a command in
  // flight, which still reads its reports, nor `keeping`, which its caller is about to use: while those are more than
  // the bound, the map holds them all, and the last command to end brings it back within it
  const trimReports = (keeping?: Target.NavigableId) => {
    if (reportsIn.size <= maxNavigables) return
    for (const [key, each] of reportsIn) {
      if (reportsIn.size <= maxNavigables) return
      if (each.inFlight > 0 || key === keeping) continue
      reportsIn.delete(key)
    }
  }
  const reported = (navigable: Target.NavigableId, id: PageNavigation.Id, url: string) => {
    const reports = reportsOf(navigable)
    trimReports(navigable)
    if (reports.seen.has(id)) return
    reports.seen.add(id)
    if (reports.seen.size > maxNavigations) reports.seen.delete(reports.seen.values().next().value!)
    reports.previous = reports.latest
    reports.latest = { navigation: id, url, sequence: ++reportedSequence }
    // The first reported since a command was sent is the only one the command could name, so it is held for it
    for (const command of reports.commands) {
      if (command.first !== undefined) continue
      command.first = id
      hold(id)
    }
  }
  // The paused requests of navigations, by obligation, until they are decided, the browser ends them or their hop,
  // or their navigable goes
  const pausedNavigations = NetworkIndex.bounded<Adapter.ObligationId, Progress>(maxHops)
  // Ends a pause: only the obligation that opened it can, so an earlier hop's leaves the one a later hop opened
  // A pause's progress, by its obligation: from the bounded index, or for a held navigation by the obligation it
  // records, whatever the index dropped
  const pausedEntry = (obligation: Adapter.ObligationId): Progress | undefined => {
    const indexed = pausedNavigations.get(obligation)
    if (Option.isSome(indexed)) return indexed.value
    for (const entry of pinned.values()) if (entry.pausedBy === obligation) return entry
    return undefined
  }
  const unpause = (obligation: Adapter.ObligationId) => {
    const entry = pausedEntry(obligation)
    pausedNavigations.delete(obligation)
    if (entry === undefined || entry.pausedBy !== obligation) return
    entry.pausedBy = undefined
    entry.paused = Option.none()
  }
  // Drops what the fold keeps of the navigations in navigables that went. A held outcome entry stays until its last
  // holder releases it: a caller still waits on it
  const forgetProgress = (gone: (navigable: Target.NavigableId) => boolean) => {
    for (const navigable of reportsIn.keys()) if (gone(navigable)) reportsIn.delete(navigable)
    for (const [id, entry] of progress.entries()) if (gone(entry.navigable)) progress.delete(id)
    for (const [id, entry] of pinned) {
      if (gone(entry.navigable)) pinned.delete(id)
    }
    for (const [hop, entry] of navigationHops.entries()) if (gone(entry.navigable)) navigationHops.delete(hop)
    for (const [obligation, entry] of pausedNavigations.entries()) {
      if (gone(entry.navigable)) pausedNavigations.delete(obligation)
    }
  }
  // A navigation's latest request hop, which a new hop replaces, with what was seen of the hop before it; nothing
  // for a navigable the fold no longer has
  const requested = (
    navigable: Target.NavigableId,
    id: PageNavigation.Id,
    hop: NetworkRequest.HopId,
    url: string
  ): Progress | undefined => {
    if (!known(navigable)) return undefined
    reported(navigable, id, url)
    const entry = progressOf(id, navigable)
    if (entry.hop !== hop) {
      entry.hop = hop
      entry.request = Option.some({ url, sent: clock.now() })
      entry.paused = Option.none()
      entry.pausedBy = undefined
      entry.status = Option.none()
    }
    return entry
  }
  const responses = NetworkIndex.bounded<NetworkRequest.HopId, NetworkResponse.NetworkResponse>(maxResponses)
  const hops = NetworkIndex.hops<Model.HopEntry, Model.HopEnd>(maxHops, { _tag: "Forgotten" }, (hop) => {
    if (Option.isSome(hop.context)) hop.context.value.timings?.delete(hop.request.hop)
    if (Option.isSome(hop.context)) hop.context.value.sizes?.delete(hop.request.hop)
    Deferred.doneUnsafe(hop.sentKnown, Effect.void)
  })
  // Provisional hops adopted onto a real hop by `RequestSent.adopted`, bounded as the hops are, keeping aliases whose
  // target hop is still retained
  const adoptedHops = new Map<NetworkRequest.HopId, NetworkRequest.HopId>()
  const canonicalHop = (hop: NetworkRequest.HopId): NetworkRequest.HopId => adoptedHops.get(hop) ?? hop
  const evictAdopted = () => {
    let fallback: NetworkRequest.HopId | undefined = undefined
    for (const [alias, target] of adoptedHops) {
      if (Option.isSome(hops.get(target))) continue
      if (!responses.has(target)) {
        adoptedHops.delete(alias)
        return
      }
      fallback ??= alias
    }
    adoptedHops.delete(fallback ?? adoptedHops.keys().next().value!)
  }
  // The requests routes changed before their request event came, which the event's hop takes, bounded as the hops are
  const continuedEarly = new Map<NetworkRequest.HopId, Model.ContinuedRequest>()
  // Responses routes fulfilled hops with before the hops' request events, bounded as the hops are
  const fulfilledEarly = new Map<NetworkRequest.HopId, Adapter.Fulfillment>()
  const takeFulfilled = (hop: NetworkRequest.HopId) => {
    const fulfillment = fulfilledEarly.get(hop)
    fulfilledEarly.delete(hop)
    return Option.fromUndefinedOr(fulfillment)
  }
  // Hops the adapter named before their request event, until the event comes or the adapter withdraws them
  const issued = new Map<NetworkRequest.HopId, Deferred.Deferred<Model.IssuedHop>>()
  // The requests this runtime handed route handlers: by identity, so a decoded copy or another runtime's request
  // with the same id isn't one, and weakly, so a handler that drops its request lets it go
  const handed = new WeakSet<NetworkRequest.NetworkRequest>()
  const settleIssued = (hop: NetworkRequest.HopId, settled: Model.IssuedHop) => {
    // Its request event has made its hop, which took any early record, or won't come
    continuedEarly.delete(hop)
    fulfilledEarly.delete(hop)
    const waiting = issued.get(hop)
    if (waiting === undefined) return
    issued.delete(hop)
    Deferred.doneUnsafe(waiting, Effect.succeed(settled))
  }
  const realmDocuments = new Map<Target.RealmId, Target.DocumentId>()
  /** Each window realm's frame, which a page script's connection reports came from. */
  const realmFrames = new Map<Target.RealmId, Target.NavigableId>()
  const realmOwners = new Map<Target.RealmId, Model.Owner>()
  const workers = new Map<Target.RealmId, Model.WorkerEntry>()
  const downloads = new Map<Download.Id, Model.DownloadEntry>()
  const connections = new Map<NetworkConnection.Id, Model.ConnectionEntry>()
  /** The error each connection reported, which its close then ends it with. */
  const connectionErrors = new Map<NetworkConnection.Id, string>()
  const prompts = new Map<Dialog.PromptId, Model.PromptEvent>()
  // Who is deciding each open dialog, recorded before the decision is sent, since a browser can report the close
  // before it answers the command that sent it
  const deciders = new Map<Dialog.PromptId, Model.DialogDecider>()
  // Popups whose URL is still unknown, until their first navigation starts
  const popupUrls = new Map<
    Target.NavigableId,
    {
      readonly channel: Events.Channel<Model.PopupEvent>
      readonly entry: Events.Entry<Model.PopupEvent>
      readonly url: Model.PopupEvent["url"]
    }
  >()
  const lost = yield* Deferred.make<void>()
  const obligations = yield* Queue.unbounded<Obligations.Obligation>()

  // ── Reads ──

  /** The page a navigable belongs to: itself, or a frame's page. */
  const pageOf = (navigable: Target.NavigableId): Option.Option<Model.PageEntry> =>
    Option.fromNullishOr(pages.get(navigable) ?? frames.get(navigable))

  const documentOf = (navigable: Target.NavigableId): Effect.Effect<Option.Option<Target.DocumentId>> =>
    Effect.gen(function*() {
      const page = pages.get(navigable)
      if (page !== undefined) {
        const { status } = yield* page.state.get
        return status._tag === "Open" ? Option.some(status.document.id) : Option.none()
      }
      const owner = frames.get(navigable)
      if (owner === undefined) return Option.none()
      const frame = (yield* owner.state.get).frames.find((each) => each.id === navigable)
      return Option.flatMap(Option.fromNullishOr(frame), (each) => each.document).pipe(
        Option.filter((document) => documents.has(document))
      )
    })

  const ownerOfPage = (page: Option.Option<Model.PageEntry>): Model.Owner =>
    Option.isNone(page) ? nobody : { page, context: Option.some(page.value.contextEntry) }

  /**
   * Publishes to the page's channel and its context's, whichever there are. A held page's events reach only its own
   * channels, which nothing outside can reach before it is published: its context's wait in its hold, released in
   * order once it is ready, or dropped with it if it never is.
   */
  const publish = <A>(
    owner: Model.Owner,
    value: A,
    pageChannel: (events: Model.PageEvents) => Events.Channel<A>,
    contextChannel: (events: Model.ContextEvents) => Events.Channel<A>
  ) => {
    const navigated = Option.isSome(owner.page) ? owner.page.value.navigated : undefined
    if (Option.isSome(owner.page)) Events.publish(pageChannel(owner.page.value.events), value, navigated)
    if (Option.isNone(owner.context)) return
    const channel = contextChannel(owner.context.value.events)
    const held = Option.isSome(owner.page) ? heldPages.get(owner.page.value.id) : undefined
    if (held !== undefined && held.entry === owner.page.pipe(Option.getOrUndefined)) {
      if (!held.failed) held.withheld.push(() => Events.publish(channel, value, navigated))
      return
    }
    Events.publish(channel, value, navigated)
  }

  const publishLifecycle = (page: Model.PageEntry, event: PageLifecycle.PageLifecycle) =>
    publish(ownerOfPage(Option.some(page)), event, (events) => events.lifecycle, (events) => events.lifecycle)

  const updateOpen = (
    page: Model.PageEntry,
    change: (open: Extract<Model.PageStatus, { _tag: "Open" }>) => Model.PageStatus
  ) => update(page.state, (state) => state.status._tag === "Open" ? { ...state, status: change(state.status) } : state)

  const syncInputGuard = Effect.fnUntraced(function*(page: Model.PageEntry) {
    if (page.inputGuard.pending.size === 0) return
    const state = page.state.getUnsafe()
    for (const item of page.inputGuard.pending) {
      if (item.done || !documents.has(item.document)) continue
      const polled = item.removal.pollUnsafe()
      if (polled !== undefined) {
        if (item.failOnError) {
          const exit = Exit.isSuccess(polled) && Exit.isExit(polled.value) ? polled.value : polled
          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause) && !page.inputGuard.broken) {
            page.inputGuard.broken = true
            yield* page.input.resize(0)
          }
        }
        continue
      }
      if (!item.holding && Navigated.childPendingNavigation(state, page.id, item.frame) === undefined) {
        item.holding = true
        page.inputGuard.holds++
        yield* page.input.resize(0)
      }
    }
  })

  /** Takes a navigation off its page's `navigating`. */
  const stopNavigating = Effect.fnUntraced(function*(id: PageNavigation.Id) {
    const page = navigatingPages.get(id)
    if (page === undefined) return
    navigatingPages.delete(id)
    yield* update(page.state, (state) => ({
      ...state,
      navigating: state.navigating.filter((each) => each.navigation !== id)
    }))
    yield* syncInputGuard(page)
  })

  /** The navigation's entry, made now if it isn't there yet. */
  const navigation = (id: PageNavigation.Id): Model.NavigationEntry => {
    const kept = heldEntries.get(id)
    if (kept !== undefined) return kept
    return Option.getOrElse(navigations.get(id), () => {
      const entry: Model.NavigationEntry = {
        id,
        outcome: Deferred.makeUnsafe<Adapter.NavigationOutcome>(),
        removed: Deferred.makeUnsafe<void>()
      }
      if (holds.has(id)) heldEntries.set(id, entry)
      else navigations.set(id, entry)
      return entry
    })
  }

  // The pointer guards whose verdict an action waits for, by token, until it has it
  const guards = new Map<string, Deferred.Deferred<string | null>>()
  const reports = new Map<string, Array<string>>()

  // ── Ending things ──

  const endDocument = (id: Target.DocumentId, reason: Target.CloseReason) =>
    Effect.suspend(() => {
      const entry = documents.get(id)
      if (entry === undefined) return Effect.void
      documents.delete(id)
      return Deferred.succeed(entry.ended, reason)
    })

  /**
   * Removes a frame and the frames inside it, and ends their documents and their open navigations: a browser can
   * report a removed frame's navigation as failed after the removal, or never, so each ends here, once, with the
   * frame's removal.
   */
  const removeFrame = Effect.fnUntraced(function*(
    page: Model.PageEntry,
    id: Target.NavigableId,
    reason: Target.CloseReason
  ) {
    const list = (yield* page.state.get).frames
    const gone = new Set([id])
    for (let grew = true; grew;) {
      grew = false
      for (const frame of list) {
        if (!gone.has(frame.id) && gone.has(frame.parent)) {
          gone.add(frame.id)
          grew = true
        }
      }
    }
    for (const hop of hops.values()) {
      const initiator = hop.request.initiator
      if (initiator._tag === "Document" && gone.has(initiator.navigable)) {
        if (Option.isSome(hop.context)) hop.context.value.timings?.delete(hop.request.hop)
        if (Option.isSome(hop.context)) hop.context.value.sizes?.delete(hop.request.hop)
        Deferred.doneUnsafe(hop.sentKnown, Effect.void)
      }
    }
    for (const frame of gone) {
      frames.delete(frame)
      page.contextEntry.storageSources?.origins.delete(frame)
    }
    // Callers hear of a frame's own removal. One that goes with its page says nothing: the page's end says why
    if (reason._tag === "FrameDetached") {
      for (const entries of [heldEntries.values(), navigations.values()]) {
        for (const entry of entries) {
          if (entry.navigable !== undefined && gone.has(entry.navigable)) {
            Deferred.doneUnsafe(entry.removed, Effect.void)
          }
        }
      }
    }
    forgetProgress((navigable) => gone.has(navigable))
    for (const frame of list) {
      if (gone.has(frame.id)) publishLifecycle(page, { _tag: "FrameRemoved", page: page.id, frame: frame.id })
    }
    for (const start of started.values()) {
      if (start.page !== page || !gone.has(start.frame)) continue
      started.delete(start.navigation)
      publish(
        ownerOfPage(Option.some(page)),
        {
          navigation: start.navigation,
          page: page.id,
          frame: start.frame,
          url: start.url,
          outcome: { _tag: "FrameRemoved" }
        },
        (events) => events.navigation,
        (events) => events.navigation
      )
    }
    forgetNavigations(page, (frame) => gone.has(frame))
    yield* update(page.state, (state) => ({
      ...state,
      frames: state.frames.filter((frame) => !gone.has(frame.id)),
      navigating: state.navigating.filter((each) => !gone.has(each.frame))
    }))
    for (const document of Array.from(documents.values())) {
      if (gone.has(document.navigable)) yield* endDocument(document.id, new Target.FrameDetached({}))
    }
  })

  const endWorker = Effect.fnUntraced(function*(worker: Model.WorkerEntry, reason: Target.CloseReason) {
    if (!workers.delete(worker.realm)) return
    realmOwners.delete(worker.realm)
    for (const hop of hops.values()) {
      const initiator = hop.request.initiator
      if (initiator._tag === "Worker" && initiator.realm === worker.realm) {
        if (Option.isSome(hop.context)) hop.context.value.timings?.delete(hop.request.hop)
        if (Option.isSome(hop.context)) hop.context.value.sizes?.delete(hop.request.hop)
        Deferred.doneUnsafe(hop.sentKnown, Effect.void)
      }
    }
    const without = <S extends { readonly workers: ReadonlyArray<Model.WorkerEntry> }>(state: S): S => ({
      ...state,
      workers: state.workers.filter((each) => each !== worker)
    })
    if (Option.isSome(worker.page)) yield* update(worker.page.value.state, without)
    if (Option.isSome(worker.context)) yield* update(worker.context.value.state, without)
    yield* Deferred.succeed(worker.closed, reason)
  })

  const endConnection = Effect.fnUntraced(function*(connection: Model.ConnectionEntry, reason: Target.CloseReason) {
    if (!connections.delete(connection.id)) return
    connectionErrors.delete(connection.id)
    Events.end(connection.frames, endOf(reason))
    yield* Deferred.succeed(connection.closed, reason)
  })

  /** Adds a connection a page's browser or script reported, and publishes it to its page and context. */
  const openConnection = Effect.fnUntraced(function*(
    page: Model.PageEntry,
    fact: {
      readonly connection: NetworkConnection.Id
      readonly kind: NetworkConnection.Kind
      readonly url: Url.Url
      readonly handshake?: NetworkRequest.HopId | undefined
    },
    observedBy: Model.ConnectionEntry["observedBy"],
    frame?: Target.NavigableId
  ) {
    const context = page.contextEntry
    const listener = context.storageSources
    if (listener !== undefined) {
      const url = URL.parse(fact.url)
      if (url !== null) {
        if (url.protocol === "ws:") url.protocol = "http:"
        else if (url.protocol === "wss:") url.protocol = "https:"
        if (url.protocol === "http:" || url.protocol === "https:") listener.observe([url.origin], true, page)
      }
    }
    const connection: Model.ConnectionEntry = {
      id: fact.connection,
      kind: fact.kind,
      url: fact.url,
      openedAt: DateTime.nowUnsafe(),
      page,
      frame,
      handshake: fact.handshake,
      observedBy,
      frames: Events.make({ _tag: "Page", id: page.id }, () => context.state.getUnsafe().settings.eventLog),
      closed: yield* Deferred.make<Target.CloseReason>()
    }
    connections.set(fact.connection, connection)
    publish(ownerOfPage(Option.some(page)), connection, (events) => events.connection, (events) => events.connection)
  })

  /** A connection's frame, error, overflow or end, whoever reported it. */
  const connectionFact = Effect.fnUntraced(function*(
    fact: Exclude<Model.ScriptConnectionFact, { readonly _tag: "ConnectionOpened" }>
  ) {
    const connection = connections.get(fact.connection)
    if (connection === undefined) return
    switch (fact._tag) {
      case "ConnectionFrame": {
        Events.publish(connection.frames, fact.frame)
        return
      }
      case "ConnectionFailed": {
        connectionErrors.set(fact.connection, fact.error)
        return
      }
      case "ConnectionOverflowed": {
        // Its frames stop where its reporter stopped; its end is still reported
        Events.end(connection.frames, {
          normal: false,
          reason: new Target.NetworkConnectionClosed({}),
          overflowed: true
        })
        return
      }
      case "ConnectionUnobserved": {
        yield* endConnection(connection, new Target.NetworkConnectionUnobserved({}))
        return
      }
      case "ConnectionClosed": {
        const error = connectionErrors.get(fact.connection)
        yield* endConnection(
          connection,
          fact.reason ??
            (error === undefined
              ? new Target.NetworkConnectionClosed({})
              : new Target.NetworkConnectionFailed({ error }))
        )
        return
      }
    }
  })

  /** A page script's report, attributed through the realm that sent it. */
  const reportConnection = (realm: Target.RealmId, fact: Model.ScriptConnectionFact): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (fact._tag !== "ConnectionOpened") return connectionFact(fact)
      const page = realmOwners.get(realm)?.page ?? Option.none()
      return Option.isNone(page) ? Effect.void : openConnection(page.value, fact, "script", realmFrames.get(realm))
    })

  /** Ends a download its context took with it, unless it already ended. */
  const cancelDownload = (download: Model.DownloadEntry) =>
    update(
      download.state,
      (state): Model.DownloadState =>
        state.status._tag === "InProgress" ? { ...state, status: { _tag: "Canceled" } } : state
    )

  /**
   * Pages a backend added held until their `PageReady`: known, so the facts about them fold, but not yet in their
   * context's pages, the page list, their opener's popups or any of their context's event channels, whose events
   * wait in `withheld`. One whose initialization failed stays here, `failed`, until it ends, so nothing it does
   * after reaches its context either: it is never published.
   */
  const heldPages = new Map<
    Target.NavigableId,
    {
      readonly entry: Model.PageEntry
      url: Url.Url
      failed: boolean
      readonly withheld: Array<() => void>
    }
  >()

  /** Reports a page: to its opener, as a popup, and in its context's pages and the page list. */
  const publishPage = Effect.fnUntraced(
    function*(entry: Model.PageEntry, opener: Option.Option<Model.PageEntry>, url: Url.Url) {
      // A popup is reported to its opener, when the backend names one; before the context's pages change, so a
      // caller woken by that change subscribes after it, as with every event
      if (Option.isSome(opener)) {
        const known = placeholder(url) ? Option.none<Url.Url>() : Option.some(url)
        const event: Model.PopupEvent = { page: entry, url: yield* cell(known) }
        const published = Events.publish(opener.value.events.popup, event)
        if (Option.isNone(known)) {
          popupUrls.set(entry.id, { channel: opener.value.events.popup, entry: published, url: event.url })
        }
      }
      // Forked, since a scope that already closed runs the release at once, and the fold must not wait on the
      // browser
      const owner = entry.state.getUnsafe().owner
      if (Option.isSome(owner)) {
        yield* Scope.addFinalizer(owner.value, options.release(entry, owner.value)).pipe(Effect.forkIn(modelScope))
      }
      yield* update(entry.contextEntry.state, (state) => ({ ...state, pages: [...state.pages, entry] }))
      yield* update(pageList, (list) => [...list, entry])
    }
  )

  /**
   * Links the popups waiting for the page or frame `id` to its page, `opener`. One the opener opened takes the
   * opener's owner, as at its addition, and its release is added to that scope now if the popup is already
   * published; a held one's is added when it is published.
   */
  const resolveOpener = Effect.fnUntraced(function*(id: Target.NavigableId, opener: Model.PageEntry) {
    const waiting = awaitingOpener.get(id)
    if (waiting === undefined) return
    awaitingOpener.delete(id)
    for (const popup of waiting) popup.opener = opener.asOpener
    yield* passOwner(opener)
  })

  /**
   * Passes a page's owner on to the live popups linked to it that it opened and that have none yet, and to theirs. A
   * published popup's release is added to that scope now; a held one's is added when it is published.
   */
  const passOwner = Effect.fnUntraced(function*(from: Model.PageEntry) {
    const owner = from.state.getUnsafe().owner
    if (Option.isNone(owner)) return
    const next = [from]
    for (let page = next.pop(); page !== undefined; page = next.pop()) {
      for (const popup of pages.values()) {
        if (popup.opener?.page !== page) continue
        if (!opened.has(popup) || Option.isSome(popup.state.getUnsafe().owner)) continue
        yield* update(popup.state, (state) => ({ ...state, owner }))
        if (!heldPages.has(popup.id)) {
          // Forked, as in `publishPage`
          yield* Scope.addFinalizer(owner.value, options.release(popup, owner.value)).pipe(Effect.forkIn(modelScope))
        }
        next.push(popup)
      }
    }
  })

  /**
   * The live page a held popup is reported on when it is published or fails: the page it is linked to by then, which
   * can have been reported after the popup.
   */
  const heldOpener = (entry: Model.PageEntry): Option.Option<Model.PageEntry> => {
    const page = entry.opener?.page
    return opened.has(entry) && page !== undefined && pages.get(page.id) === page ? Option.some(page) : Option.none()
  }

  const endPage = Effect.fnUntraced(function*(page: Model.PageEntry, reason: Target.CloseReason) {
    if (page.contextEntry.timings !== undefined) {
      for (const hop of hops.values()) {
        if (Option.getOrUndefined(hop.page) === page) page.contextEntry.timings.delete(hop.request.hop)
      }
    }
    if (page.contextEntry.sizes !== undefined) {
      for (const hop of hops.values()) {
        if (Option.getOrUndefined(hop.page) === page) page.contextEntry.sizes.delete(hop.request.hop)
      }
    }
    pages.delete(page.id)
    const crash = reason._tag === "PageCrashed"
    if (crash) crashed.set(page.id, page)
    // A page that ends other than by crashing is never given as an opener again
    else page.asOpener.page = undefined
    page.contextEntry.storageSources?.origins.delete(page.id)
    if (page.opener === undefined && Option.isSome(page.openerId)) {
      const waiting = awaitingOpener.get(page.openerId.value)
      waiting?.delete(page)
      if (waiting?.size === 0) awaitingOpener.delete(page.openerId.value)
    }
    yield* update(pageList, (list) => list.filter((each) => each !== page))
    popupUrls.delete(page.id)
    // A dialog open as its page ends reports no close, so its records go with the page
    for (const [id, prompt] of prompts) {
      if (prompt.page !== page.id) continue
      prompts.delete(id)
      deciders.delete(id)
    }
    const closing = new Set<Target.NavigableId>([page.id])
    for (const [frame, owner] of frames) {
      if (owner !== page) continue
      closing.add(frame)
      frames.delete(frame)
      if (crash) crashed.set(frame, page)
      page.contextEntry.storageSources?.origins.delete(frame)
    }
    forgetProgress((navigable) => closing.has(navigable))
    // Its close is an event before its channels end, so a page's stream and its context's both see it
    publishLifecycle(page, { _tag: "Closed", page: page.id, frame: page.id, reason })
    heldPages.delete(page.id)
    forgetNavigations(page, () => true)
    const how = endOf(reason)
    for (const channel of Object.values(page.events)) Events.end(channel as Events.Channel<unknown>, how)
    yield* update(page.state, (state): Model.PageState => ({
      ...state,
      status: state.status._tag === "Closed" ? state.status : { _tag: "Closed", reason, url: state.status.url },
      frames: [],
      navigating: [],
      workersPending: false
    }))
    // Out of its context's pages before its end is told, so whoever waits for the end, as `Page.close` does, finds
    // it gone from the context too
    yield* update(page.contextEntry.state, (state) => ({
      ...state,
      pages: state.pages.filter((each) => each !== page)
    }))
    // A removed page can leave requests without terminal network events. Settle their header waits with
    // what is already known; do not invent a network failure or attribute still-ambiguous ExtraInfo.
    for (const hop of hops.values()) {
      if (Option.isSome(hop.page) && hop.page.value === page) Deferred.doneUnsafe(hop.sentKnown, Effect.void)
    }
    yield* Deferred.succeed(page.closed, reason)
    for (const document of Array.from(documents.values())) {
      if (closing.has(document.navigable)) yield* endDocument(document.id, reason)
    }
    for (const worker of Array.from(workers.values())) {
      if (Option.isSome(worker.page) && worker.page.value === page) yield* endWorker(worker, reason)
    }
    for (const connection of Array.from(connections.values())) {
      if (connection.page === page) yield* endConnection(connection, reason)
    }
  })

  const ensureContext = Effect.fnUntraced(function*(id: UserContext.Id, isDefault: boolean, created = false) {
    const existing = contexts.get(id)
    if (existing !== undefined) return existing
    const target: Target.Description = { _tag: "UserContext" }
    const state = yield* cell<Model.ContextState>({
      pages: [],
      workers: [],
      closed: Option.none(),
      settings: defaultSettings,
      routes: [],
      grants: []
    })
    const cap = () => state.getUnsafe().settings.eventLog
    const entry: Model.ContextEntry = {
      id,
      isDefault,
      state,
      closed: yield* Deferred.make<Target.CloseReason>(),
      events: {
        autoResolution: Events.make(target, cap),
        dialogClose: Events.make(target, cap),
        navigation: Events.make(target, cap),
        lifecycle: Events.make(target, cap),
        request: Events.make(target, cap),
        response: Events.make(target, cap),
        requestEnd: Events.make(target, cap),
        console: Events.make(target, cap),
        exception: Events.make(target, cap),
        download: Events.make(target, cap),
        worker: Events.make(target, cap),
        connection: Events.make(target, cap)
      }
    }
    if (created) entry.awaitingHandle = true
    contexts.set(id, entry)
    yield* update(contextList, (list) => [...list, entry])
    return entry
  })

  const endContext = Effect.fnUntraced(function*(entry: Model.ContextEntry, reason: Target.CloseReason) {
    entry.timings?.clear()
    entry.sizes?.clear()
    contexts.delete(entry.id)
    // Its crashed pages are no longer given as openers
    for (const [id, page] of crashed) {
      if (page.contextEntry !== entry) continue
      crashed.delete(id)
      page.asOpener.page = undefined
    }
    yield* update(contextList, (list) => list.filter((each) => each !== entry))
    for (const hop of hops.values()) {
      if (Option.isSome(hop.context) && hop.context.value === entry) Deferred.doneUnsafe(hop.sentKnown, Effect.void)
    }
    const how = endOf(reason)
    for (const channel of Object.values(entry.events)) Events.end(channel as Events.Channel<unknown>, how)
    for (const worker of Array.from(workers.values())) {
      if (Option.isSome(worker.context) && worker.context.value === entry) yield* endWorker(worker, reason)
    }
    for (const download of Array.from(downloads.values())) {
      if (download.context === entry) {
        downloads.delete(download.id)
        yield* cancelDownload(download)
      }
    }
    yield* update(entry.state, (state) => ({ ...state, closed: Option.some(reason) }))
    yield* Deferred.succeed(entry.closed, reason)
  })

  /** Ends a hop the browser reported ending, and publishes the end once, to the hop's owner. */
  const endHop = (id: NetworkRequest.HopId, end: Model.RequestEndEvent["end"]) => {
    navigationHops.delete(id)
    // A pause ends with its request
    for (const [obligation, entry] of pausedNavigations.entries()) if (entry.hop === id) unpause(obligation)
    for (const entry of pinned.values()) if (entry.hop === id && entry.pausedBy !== undefined) unpause(entry.pausedBy)
    const hop = hops.get(id)
    if (Option.isNone(hop)) return
    Deferred.doneUnsafe(hop.value.sentKnown, Effect.void)
    if (Deferred.isDoneUnsafe(hop.value.end)) return
    Deferred.doneUnsafe(hop.value.end, Effect.succeed(end))
    publish(hop.value, { hop: hop.value, end }, (events) => events.requestEnd, (events) => events.requestEnd)
  }

  /** The URL a navigation ended at, by its outcome's document; else where it was going. */
  const endedAt = (outcome: Adapter.NavigationOutcome, url: Url.Url) => {
    switch (outcome._tag) {
      case "Committed":
      case "SameDocument":
      case "Restored":
      case "Activated": {
        const document = documents.get(outcome.document)
        return document === undefined ? url : document.state.getUnsafe().url
      }
      default:
        return url
    }
  }

  /** Where an event from a request belongs: its document's page, or its worker's owner. */
  const ownerOfRequest = (request: NetworkRequest.NetworkRequest | Model.PausedRequestEvent["request"]) => {
    const initiator = request.initiator
    return initiator._tag === "Document"
      ? ownerOfPage(pageOf(initiator.navigable))
      : initiator._tag === "Worker"
      ? realmOwners.get(initiator.realm) ?? nobody
      : nobody
  }

  /**
   * Whose a request event or a paused request is: the page the backend names for a request whose initiator names
   * no frame; else its initiator's owner; else, when that has neither a page nor a context, as for an unattributed
   * request or one whose frame's page has closed, the context the backend names.
   */
  const ownerOfReported = (
    request: NetworkRequest.NetworkRequest,
    page: Target.NavigableId | undefined,
    context: UserContext.Id | undefined
  ): Model.Owner => {
    if (page !== undefined) return ownerOfPage(pageOf(page))
    const owner = ownerOfRequest(request)
    return context !== undefined && Option.isNone(owner.page) && Option.isNone(owner.context)
      ? { page: Option.none(), context: Option.fromNullishOr(contexts.get(context)) }
      : owner
  }

  /**
   * Where a kept hop's events belong now: its initiator's owner, or for an unattributed request, the context its
   * request event named, which nothing later changes.
   */
  const ownerOfHop = (hop: Model.HopEntry): Model.Owner =>
    hop.request.initiator._tag === "Unattributed"
      ? { page: Option.none(), context: hop.context }
      : ownerOfRequest(hop.request)

  // ── Facts ──

  const fold = (fact: Adapter.Fact): Effect.Effect<void> =>
    Effect.gen(function*() {
      switch (fact._tag) {
        case "UserContextAdded": {
          const entry = yield* ensureContext(fact.context, fact.isDefault, fact.created === true)
          if (fact.requestTiming) entry.timings ??= new Map()
          if (fact.requestSizes) entry.sizes ??= new Map()
          return
        }
        case "UserContextReleased": {
          const context = contexts.get(fact.context)
          if (context === undefined || context.awaitingHandle !== true) return
          context.awaitingHandle = false
          yield* update(contextList, (list) => [...list])
          return
        }
        case "UserContextRemoved": {
          const context = contexts.get(fact.context)
          if (context === undefined) return
          contexts.delete(fact.context)
          for (const page of Array.from(pages.values())) {
            if (page.context === fact.context) {
              yield* endPage(page, fact.reason ?? new Target.PageClosed({ by: "userContextRemoved" }))
            }
          }
          yield* endContext(context, fact.reason ?? new Target.UserContextRemoved({}))
          return
        }
        case "PageAdded": {
          if (pages.has(fact.page)) return
          const context = yield* ensureContext(fact.context, false)
          const target: Target.Description = { _tag: "Page", id: fact.page }
          const cap = () => context.state.getUnsafe().settings.eventLog
          const opener = fact.kind === "popup" && fact.origin._tag === "Opened"
            ? Option.flatMap(fact.origin.opener, (id) => Option.fromNullishOr(pages.get(id)))
            : Option.none()
          const openerId = fact.origin._tag === "Created" ? Option.none<Target.NavigableId>() : fact.origin.opener
          // A popup a frame opened names that frame's page; one added after its opener crashed names the crashed
          // page, though it isn't reported on that page's popups, which ended with it
          const openerPage = Option.isSome(openerId) ? openerOf(openerId.value) : undefined
          // Owned with its opener, released by the scope that acquired it (CONCEPTS.md §3), whichever of the
          // opener's crash and the popup's addition the backend reported first
          const ownable = fact.kind === "popup" && fact.origin._tag === "Opened"
          const owner = ownable && openerPage !== undefined
            ? openerPage.state.getUnsafe().owner
            : Option.none<Scope.Scope>()
          const entry: Model.PageEntry = {
            execution: Execution.ordinary,
            id: fact.page,
            context: fact.context,
            contextEntry: context,
            state: yield* cell<Model.PageState>({
              dialog: Option.none(),
              status: { _tag: "Opening", url: fact.url },
              frames: [],
              workers: [],
              navigating: [],
              owner,
              promptHandlers: [],
              chooserHandlers: [],
              routes: [],
              stayed: 0
            }),
            closed: yield* Deferred.make<Target.CloseReason>(),
            input: yield* Semaphore.make(1),
            inputGuard: { holds: 0, broken: false, pending: new Set() },
            running: fact.running === true,
            inputState: Input.make(),
            frameRefs: { numbers: new Map(), last: 0 },
            navigated: Events.navigated(),
            events: {
              popup: Events.make(target, cap),
              dialog: Events.make(target, cap),
              handledDialog: Events.make(target, cap),
              dialogClose: Events.make(target, cap),
              fileChooser: Events.make(target, cap),
              autoResolution: Events.make(target, cap),
              navigation: Events.make(target, cap),
              lifecycle: Events.make(target, cap),
              request: Events.make(target, cap),
              response: Events.make(target, cap),
              requestEnd: Events.make(target, cap),
              console: Events.make(target, cap),
              exception: Events.make(target, cap),
              download: Events.make(target, cap),
              worker: Events.make(target, cap),
              connection: Events.make(target, cap)
            },
            openerId,
            opener: openerPage?.asOpener,
            asOpener: { page: undefined }
          }
          entry.asOpener.page = entry
          if (ownable) opened.add(entry)
          pages.set(fact.page, entry)
          if (entry.opener === undefined && Option.isSome(openerId)) {
            const waiting = awaitingOpener.get(openerId.value)
            if (waiting === undefined) awaitingOpener.set(openerId.value, new Set([entry]))
            else waiting.add(entry)
          }
          yield* resolveOpener(fact.page, entry)
          // Known at once, so the facts about it fold, but published only once it is ready when the backend says so
          if (fact.held === true) {
            heldPages.set(fact.page, { entry, url: fact.url, failed: false, withheld: [] })
          } else yield* publishPage(entry, opener, fact.url)
          return
        }
        case "PageReady": {
          const held = heldPages.get(fact.page)
          if (held === undefined || held.failed) return
          heldPages.delete(fact.page)
          // Published before its events, so a caller woken by one finds the page in its context
          yield* publishPage(held.entry, heldOpener(held.entry), held.url)
          for (const release of held.withheld) release()
          return
        }
        case "PageInitializationFailed": {
          // Never published: a page that failed to initialize is not reported usable, and what it did meanwhile
          // goes with it. A wait on its opener's popups dies with the failure rather than wait for a popup that
          // will never come
          // A listed page stays listed, and what waits for it to open fails with this instead
          const listed = pages.get(fact.page)
          if (listed !== undefined) {
            yield* update(listed.state, (state) => ({ ...state, failed: fact.description }))
          }
          const held = heldPages.get(fact.page)
          if (held === undefined || held.failed) return
          held.failed = true
          held.withheld.length = 0
          const opener = heldOpener(held.entry)
          if (Option.isSome(opener)) {
            Events.publish(opener.value.events.popup, {
              page: held.entry,
              url: yield* cell(Option.none<Url.Url>()),
              failure: fact.description
            })
          }
          return
        }
        case "FramePending": {
          const page = frames.get(fact.frame)
          if (page === undefined) return
          yield* update(page.state, (state) => ({
            ...state,
            frames: state.frames.map((each) => each.id === fact.frame ? { ...each, running: fact.pending } : each)
          }))
          return
        }
        case "WorkersPending": {
          const page = pages.get(fact.page)
          if (page === undefined) return
          yield* update(page.state, (state) => ({ ...state, workersPending: fact.pending }))
          return
        }
        case "FrameAdded": {
          const page = pageOf(fact.page)
          if (Option.isNone(page)) return
          frames.set(fact.frame, page.value)
          yield* resolveOpener(fact.frame, page.value)
          const frame: Model.FrameEntry = {
            id: fact.frame,
            parent: fact.parent,
            document: Option.none(),
            url: Urls.reported("about:blank"),
            name: Option.none()
          }
          publishLifecycle(page.value, {
            _tag: "FrameAdded",
            page: page.value.id,
            frame: fact.frame,
            parent: fact.parent
          })
          yield* update(page.value.state, (state) => ({
            ...state,
            frames: [...state.frames.filter((each) => each.id !== fact.frame), frame]
          }))
          return
        }
        case "NavigationStarted": {
          // A popup's first navigation says where it was opened to
          const held = heldPages.get(fact.navigable)
          if (held !== undefined && placeholder(held.url)) held.url = fact.url
          const pending = popupUrls.get(fact.navigable)
          if (pending !== undefined && !placeholder(fact.url)) {
            popupUrls.delete(fact.navigable)
            yield* update(pending.url, () => Option.some(fact.url))
            Events.revise(pending.channel, pending.entry)
          }
          // A page's navigations are its events, and its frames' too, each naming its navigable
          const page = pageOf(fact.navigable)
          if (known(fact.navigable)) {
            progressOf(fact.navigation, fact.navigable).started = Option.some(fact.url)
            reported(fact.navigable, fact.navigation, fact.url)
          }
          if (Option.isSome(page)) {
            const entry = navigation(fact.navigation)
            entry.navigable = fact.navigable
            entry.url = fact.url
            started.set(fact.navigation, {
              navigation: fact.navigation,
              page: page.value,
              frame: fact.navigable,
              url: fact.url
            })
            if (!fact.sameDocument) {
              navigatingPages.set(fact.navigation, page.value)
              yield* update(page.value.state, (state) => ({
                ...state,
                navigating: [...state.navigating, { navigation: fact.navigation, frame: fact.navigable, url: fact.url }]
              }))
              yield* syncInputGuard(page.value)
            }
          }
          return
        }
        case "NavigableRemoved": {
          const owner = frames.get(fact.navigable)
          if (owner !== undefined) {
            // A crash removes a page's frames before the page, so each is kept here, as `endPage` keeps the page
            if (fact.reason._tag === "PageCrashed") crashed.set(fact.navigable, owner)
            yield* removeFrame(owner, fact.navigable, fact.reason)
          }
          const page = pages.get(fact.navigable)
          if (page !== undefined) yield* endPage(page, fact.reason)
          return
        }
        case "DocumentCommitted": {
          if (Option.isSome(fact.replaced)) yield* endDocument(fact.replaced.value, new Target.DocumentReplaced({}))
          const page = pages.get(fact.navigable)
          const owner = frames.get(fact.navigable)
          if (page === undefined && owner === undefined) return
          // Read guarded: a fact built by hand can leave it out
          const createdBy = fact.createdBy as Adapter.DocumentCreatedBy | undefined
          if (createdBy?._tag === "Navigation") {
            const entry = progressGet(createdBy.navigation)
            if (Option.isSome(entry)) entry.value.ended = { document: "new", outcome: "Committed" }
          } else if (createdBy?._tag === "ErrorPage") {
            const entry = progressGet(createdBy.navigation)
            if (Option.isSome(entry)) entry.value.ended = { document: "error", outcome: "Failed" }
          }
          documents.set(fact.document, {
            id: fact.document,
            navigable: fact.navigable,
            state: yield* cell<Model.DocumentState>({ url: fact.url, readiness: "loading", generation: 0, realms: 0 }),
            ended: yield* Deferred.make<Target.CloseReason>()
          })
          if (page === undefined) {
            // A frame's document: the frame's entry follows it
            yield* update(owner!.state, (state) => {
              const listener = owner!.contextEntry.storageSources
              if (listener !== undefined) committedStorage(listener, owner!, state, fact)
              return {
                ...state,
                frames: state.frames.map((frame) =>
                  frame.id === fact.navigable
                    ? { ...frame, document: Option.some(fact.document), url: fact.url, name: fact.name }
                    : frame
                )
              }
            })
            return
          }
          // A new document in the page's main frame: what its page logs from here on is since its navigation
          Events.navigate(page.navigated)
          yield* update(page.state, (state): Model.PageState => {
            const listener = page.contextEntry.storageSources
            if (listener !== undefined) committedStorage(listener, page, state, fact)
            return state.status._tag === "Closed" ? state : {
              ...state,
              status: {
                _tag: "Open",
                url: fact.url,
                document: { id: fact.document, readiness: "loading", lifecycle: "active" },
                prompt: state.status._tag === "Open" ? state.status.prompt : Option.none(),
                undecided: state.status._tag === "Open" ? state.status.undecided : Option.none()
              }
            }
          })
          return
        }
        case "DocumentUrlChanged": {
          const document = documents.get(fact.document)
          if (document === undefined) return
          yield* update(document.state, (state) => ({ ...state, url: fact.url }))
          const owner = frames.get(document.navigable)
          if (owner !== undefined) {
            yield* update(owner.state, (state) => ({
              ...state,
              frames: state.frames.map((frame) =>
                Option.contains(frame.document, fact.document) ? { ...frame, url: fact.url } : frame
              )
            }))
          }
          const page = pages.get(document.navigable)
          if (page !== undefined) {
            yield* updateOpen(page, (open) => open.document.id === fact.document ? { ...open, url: fact.url } : open)
          }
          return
        }
        // The page's status first, then the document's readiness: a wait woken by the readiness reads the status
        case "DocumentOpened": {
          const document = documents.get(fact.document)
          if (document === undefined) return
          const page = pages.get(document.navigable)
          if (page !== undefined) {
            yield* updateOpen(page, (open) =>
              open.document.id === fact.document
                ? { ...open, document: { ...open.document, readiness: "loading" } }
                : open)
          }
          yield* update(
            document.state,
            (state) => ({ ...state, readiness: "loading" as const, generation: fact.generation })
          )
          return
        }
        case "DocumentReadiness": {
          const document = documents.get(fact.document)
          if (document === undefined) return
          const page = pages.get(document.navigable)
          // The event first, then the state: `goto` returns once the state has it, and a subscription its caller
          // makes then must not see it. A backend can report a readiness more than once; the event is the change.
          const state = yield* document.state.get
          const owner = page ?? frames.get(document.navigable)
          if (state.readiness !== fact.readiness && owner !== undefined && pages.has(owner.id)) {
            publishLifecycle(owner, {
              _tag: fact.readiness === "interactive" ? "DomContentLoaded" : "Loaded",
              page: owner.id,
              frame: document.navigable,
              document: document.id,
              url: state.url
            })
          }
          if (page !== undefined) {
            yield* updateOpen(page, (open) =>
              open.document.id === fact.document
                ? { ...open, document: { ...open.document, readiness: fact.readiness } }
                : open)
          }
          yield* update(document.state, (state) => ({ ...state, readiness: fact.readiness }))
          return
        }
        case "RealmAdded": {
          if (fact.kind._tag === "Window") {
            realmDocuments.set(fact.realm, fact.kind.document)
            realmFrames.set(fact.realm, fact.kind.navigable)
            realmOwners.set(fact.realm, ownerOfPage(pageOf(fact.kind.navigable)))
            yield* stampRealms(fact.kind.document)
            return
          }
          // A worker: a dedicated one belongs to its page, a shared or service one to its context
          const page = Option.flatMap(fact.kind.page, pageOf)
          const context = Option.isSome(page)
            ? Option.some(page.value.contextEntry)
            : Option.flatMap(fact.kind.context, (id) => Option.fromNullishOr(contexts.get(id)))
          const worker: Model.WorkerEntry = {
            realm: fact.realm,
            kind: workerKinds[fact.kind.worker._tag],
            url: fact.kind.url,
            page,
            context,
            closed: yield* Deferred.make<Target.CloseReason>()
          }
          workers.set(fact.realm, worker)
          realmOwners.set(fact.realm, { page, context })
          publish({ page, context }, worker, (events) => events.worker, (events) => events.worker)
          const add = <S extends { readonly workers: ReadonlyArray<Model.WorkerEntry> }>(state: S): S => ({
            ...state,
            workers: [...state.workers, worker]
          })
          if (Option.isSome(page)) yield* update(page.value.state, add)
          if (Option.isSome(context)) yield* update(context.value.state, add)
          return
        }
        case "RealmRemoved": {
          yield* stampRealms(realmDocuments.get(fact.realm))
          realmDocuments.delete(fact.realm)
          realmFrames.delete(fact.realm)
          const worker = workers.get(fact.realm)
          if (worker !== undefined) yield* endWorker(worker, fact.reason)
          else realmOwners.delete(fact.realm)
          return
        }
        case "GuardDecided": {
          // A verdict nothing waits for, such as one that came after its action had the reply, is dropped
          const verdict = guards.get(fact.token)
          if (verdict !== undefined) {
            guards.delete(fact.token)
            yield* Deferred.succeed(verdict, fact.blocked)
          }
          return
        }
        case "GuardReported": {
          // `scope seq saw`; a report nothing waits for is dropped
          const seqEnd = fact.report.indexOf(" ", fact.report.indexOf(" ") + 1)
          reports.get(fact.report.slice(0, seqEnd))?.push(fact.report.slice(seqEnd + 1))
          return
        }
        case "ErrorDocumentAttributed": {
          // The document tree is left as it is: the original observation already changed it, and late attribution
          // of an ended document must not revive it or reset the current page's readiness. The navigation's
          // progress learns it committed an error page, before or after its end, as an `ErrorPage` commit tells it
          const entry = progressGet(fact.navigation)
          if (Option.isSome(entry)) {
            entry.value.ended = { document: "error", outcome: entry.value.ended?.outcome ?? "Failed" }
          }
          return
        }
        case "ErrorPageExpected": {
          const page = pageOf(fact.navigable)
          if (Option.isNone(page)) return
          awaitingErrorPage.add(fact.navigation)
          if (navigatingPages.has(fact.navigation)) return
          navigatingPages.set(fact.navigation, page.value)
          yield* update(page.value.state, (state) => ({
            ...state,
            navigating: [...state.navigating, { navigation: fact.navigation, frame: fact.navigable, url: fact.url }]
          }))
          yield* syncInputGuard(page.value)
          return
        }
        case "ErrorPageSettled": {
          if (awaitingErrorPage.delete(fact.navigation)) yield* stopNavigating(fact.navigation)
          return
        }
        case "NavigationEnded": {
          const reached = progressGet(fact.navigation)
          if (Option.isSome(reached)) {
            reached.value.ended = { document: endedWith(fact.outcome, reached.value.ended), outcome: fact.outcome._tag }
          }
          // A restored document had loaded before it was left, and its load isn't reported again. One that has
          // started a new load since, as `document.open()` does, is where its own events say
          if (fact.outcome._tag === "Restored") {
            const restored = fact.outcome.document
            const document = documents.get(restored)
            if (document !== undefined && (yield* document.state.get).generation === 0) {
              const page = pages.get(document.navigable)
              if (page !== undefined) {
                yield* updateOpen(page, (open) =>
                  open.document.id === restored
                    ? { ...open, document: { ...open.document, readiness: "complete" } }
                    : open)
              }
              yield* update(document.state, (state) => ({ ...state, readiness: "complete" as const }))
            }
            const page = document === undefined ? undefined : pages.get(document.navigable)
            if (page !== undefined && options.restored !== undefined) yield* options.restored(page, document!)
          }
          if ("document" in fact.outcome) {
            const document = documents.get(fact.outcome.document)
            if (document !== undefined) navigation(fact.navigation).endedUrl = (yield* document.state.get).url
          }
          // The event first, then the outcome: `goto` returns once the outcome is latched, and a `next` its caller
          // subscribes then must not see the navigation `goto` made
          if (!awaitingErrorPage.has(fact.navigation)) yield* stopNavigating(fact.navigation)
          const start = started.get(fact.navigation)
          if (Option.isSome(start)) {
            started.delete(fact.navigation)
            if (pages.has(start.value.page.id)) {
              publish(
                ownerOfPage(Option.some(start.value.page)),
                {
                  navigation: fact.navigation,
                  page: start.value.page.id,
                  frame: start.value.frame,
                  url: endedAt(fact.outcome, start.value.url),
                  outcome: fact.outcome
                },
                (events) => events.navigation,
                (events) => events.navigation
              )
            }
          }
          yield* Deferred.succeed(navigation(fact.navigation).outcome, fact.outcome)
          return
        }
        case "RequestSent": {
          const initiator = fact.request.initiator
          if (initiator._tag === "Document" && Option.isSome(initiator.navigation)) {
            navigationHops.set(fact.request.hop, {
              navigation: initiator.navigation.value,
              navigable: initiator.navigable
            })
            requested(initiator.navigable, initiator.navigation.value, fact.request.hop, fact.request.url)
          }
          const owner = ownerOfReported(fact.request, fact.page, fact.context)
          if (Option.isSome(owner.context)) {
            const listener = owner.context.value.storageSources
            if (listener !== undefined) {
              // A socket's handshake touches the origin its cookies and storage are under
              const url = URL.parse(Urls.httpScheme(fact.request.url))
              if (url !== null) listener.observe([url.origin], true, Option.getOrUndefined(owner.page))
            }
          }
          const adopted = fact.adopted !== undefined && fact.adopted !== fact.request.hop ? fact.adopted : undefined
          const continued = continuedEarly.get(fact.request.hop) ??
            (adopted === undefined ? undefined : continuedEarly.get(adopted))
          continuedEarly.delete(fact.request.hop)
          if (adopted !== undefined) continuedEarly.delete(adopted)
          // Allocate the state cell before reading `fulfilledEarly`, so `takeFulfilled` -> `hops.keep` ->
          // `adoptedHops.set` -> `settleIssued` run synchronously with zero yield points against `fold.fulfilled`.
          const state = yield* cell<Model.HopState>({
            response: Option.none(),
            sent: Option.none(),
            received: Option.none(),
            continued: Option.fromUndefinedOr(continued)
          })
          const fulfilled = Option.orElse(
            takeFulfilled(fact.request.hop),
            () => adopted === undefined ? Option.none() : takeFulfilled(adopted)
          )
          hops.keep(fact.request.hop, {
            request: fact.request,
            state,
            sentKnown: Deferred.makeUnsafe<void>(),
            end: Deferred.makeUnsafe<Model.HopEnd>(),
            // A route can fulfill a request before its request event comes
            fulfilled,
            page: owner.page,
            context: owner.context
          })
          if (adopted !== undefined) {
            adoptedHops.delete(adopted)
            adoptedHops.set(adopted, fact.request.hop)
            if (adoptedHops.size > maxHops) evictAdopted()
          }
          publish(owner, fact.request, (events) => events.request, (events) => events.request)
          const kept = hops.get(fact.request.hop)
          if (Option.isSome(kept)) {
            const reported: Model.IssuedHop = { _tag: "Reported", hop: kept.value }
            settleIssued(fact.request.hop, reported)
            if (adopted !== undefined) settleIssued(adopted, reported)
          }
          return
        }
        case "HopIssued": {
          const hop = canonicalHop(fact.hop)
          if (
            adoptedHops.has(fact.hop) || Option.isSome(hops.get(hop)) || issued.has(hop) || Deferred.isDoneUnsafe(lost)
          ) return
          issued.set(hop, Deferred.makeUnsafe<Model.IssuedHop>())
          // Bounded as the hops are: past it, the oldest is given up, and its lookups find it gone
          if (issued.size > maxHops) {
            settleIssued(issued.keys().next().value!, { _tag: "Withdrawn", targetClosed: false })
          }
          return
        }
        case "HopWithdrawn": {
          // Its request event won't come, so neither will a read of the body a route fulfilled it with
          settleIssued(fact.hop, { _tag: "Withdrawn", targetClosed: fact.targetClosed })
          return
        }
        case "HopTiming": {
          const found = hops.get(fact.hop)
          if (Option.isSome(found) && Option.isSome(found.value.context)) {
            const context = found.value.context.value
            const current = ownerOfHop(found.value)
            if (
              Option.getOrUndefined(current.context) !== context ||
              Option.getOrUndefined(current.page) !== Option.getOrUndefined(found.value.page)
            ) return
            if (
              !Deferred.isDoneUnsafe(context.closed) &&
              !Option.exists(found.value.page, (page) => Deferred.isDoneUnsafe(page.closed))
            ) {
              context.timings?.set(fact.hop, fact.timing)
            }
          }
          return
        }
        case "HopSizes": {
          const found = hops.get(fact.hop)
          if (Option.isSome(found) && Option.isSome(found.value.context)) {
            const context = found.value.context.value
            const current = ownerOfHop(found.value)
            if (
              Option.getOrUndefined(current.context) !== context ||
              Option.getOrUndefined(current.page) !== Option.getOrUndefined(found.value.page)
            ) return
            if (
              !Deferred.isDoneUnsafe(context.closed) &&
              !Option.exists(found.value.page, (page) => Deferred.isDoneUnsafe(page.closed))
            ) {
              context.sizes?.set(fact.hop, fact.sizes)
            }
          }
          return
        }
        case "ResponseReceived": {
          // A held navigation's hop is found among the held, whatever the bounded index dropped
          for (const entry of pinned.values()) {
            if (entry.hop === fact.response.hop) entry.status = Option.some(fact.response.status)
          }
          const navigating = navigationHops.get(fact.response.hop)
          if (Option.isSome(navigating)) {
            navigationHops.delete(fact.response.hop)
            responses.set(fact.response.hop, fact.response)
            const entry = progressGet(navigating.value.navigation)
            if (Option.isSome(entry) && entry.value.hop === fact.response.hop) {
              entry.value.status = Option.some(fact.response.status)
            }
          }
          const hop = hops.get(fact.response.hop)
          if (Option.isNone(hop)) return
          yield* update(hop.value.state, (state) => ({ ...state, response: Option.some(fact.response) }))
          publish(
            hop.value,
            { response: fact.response, hop: hop.value },
            (events) => events.response,
            (events) => events.response
          )
          return
        }
        case "HopHeaders": {
          const hop = hops.get(fact.hop)
          if (Option.isNone(hop)) return
          if (fact.phase === "request") {
            yield* update(hop.value.state, (state) => ({ ...state, sent: Option.some(fact.fields) }))
            Deferred.doneUnsafe(hop.value.sentKnown, Effect.void)
          } else {
            yield* update(hop.value.state, (state) => ({ ...state, received: Option.some(fact.fields) }))
          }
          return
        }
        case "RequestFinished": {
          endHop(fact.hop, {
            _tag: "Finished",
            transferBytes: fact.transferBytes,
            bodyBytes: fact.bodyBytes,
            requestHeadersBytes: fact.requestHeadersBytes,
            responseHeadersBytes: fact.responseHeadersBytes,
            at: fact.at,
            httpVersion: Option.fromUndefinedOr(fact.httpVersion),
            serverAddress: Option.fromUndefinedOr(fact.serverAddress),
            securityProtocol: Option.fromUndefinedOr(fact.securityProtocol)
          })
          return
        }
        case "RequestFailed": {
          endHop(fact.hop, {
            _tag: "Failed",
            error: fact.error,
            requestHeadersBytes: fact.requestHeadersBytes,
            responseHeadersBytes: fact.responseHeadersBytes,
            canceled: fact.canceled,
            at: fact.at
          })
          return
        }
        case "ConsoleMessage": {
          const origin = fact.message.origin
          const owner = Option.flatMap(fact.realm, (realm) => Option.fromNullishOr(realmOwners.get(realm))).pipe(
            Option.getOrElse(() => origin._tag === "Page" ? ownerOfPage(pageOf(origin.page)) : nobody)
          )
          if (fact.args !== undefined && Option.isSome(fact.realm)) {
            const channels = [
              ...Option.toArray(owner.page).map((page) => page.events.console),
              ...Option.toArray(owner.context).map((context) => context.events.console)
            ]
            // Arguments no subscription claims are released at once, apart from the fold
            yield* ConsoleArguments.keep(consoleArguments, fact.message, fact.realm.value, fact.args, channels)
              .pipe(
                Effect.forkIn(modelScope)
              )
          }
          publish(owner, fact.message, (events) => events.console, (events) => events.console)
          return
        }
        case "UncaughtException": {
          const origin = fact.exception.origin
          const owner = Option.flatMap(fact.realm, (realm) => Option.fromNullishOr(realmOwners.get(realm))).pipe(
            Option.getOrElse(() => origin._tag === "Page" ? ownerOfPage(pageOf(origin.page)) : nobody)
          )
          publish(owner, fact.exception, (events) => events.exception, (events) => events.exception)
          return
        }
        case "ConnectionOpened": {
          const page = Option.flatMap(fact.navigable, pageOf)
          if (Option.isNone(page)) return
          yield* openConnection(page.value, fact, "browser")
          return
        }
        case "ConnectionFrame":
        case "ConnectionFailed":
        case "ConnectionClosed": {
          yield* connectionFact(fact)
          return
        }
        case "DownloadStarted": {
          const page = pageOf(fact.page)
          if (Option.isNone(page) || !contexts.has(page.value.context)) return
          const context = page.value.contextEntry
          const download: Model.DownloadEntry = {
            id: fact.download,
            page: page.value,
            context,
            url: fact.url,
            suggestedFilename: fact.suggestedFilename,
            directory: context.downloads,
            state: yield* cell<Model.DownloadState>({
              status: { _tag: "InProgress", received: 0, total: Option.none() },
              path: Option.none()
            })
          }
          downloads.set(fact.download, download)
          publish(
            { page, context: Option.some(context) },
            download,
            (events) => events.download,
            (events) => events.download
          )
          return
        }
        case "DownloadProgress": {
          const download = downloads.get(fact.download)
          if (download === undefined) return
          yield* update(download.state, (state): Model.DownloadState =>
            state.status._tag === "InProgress"
              ? { ...state, status: { _tag: "InProgress", received: fact.receivedBytes, total: fact.totalBytes } }
              : state)
          return
        }
        case "DownloadEnded": {
          // What a backend reports after the download's context ended is ignored
          const download = downloads.get(fact.download)
          if (download === undefined) return
          downloads.delete(fact.download)
          const outcome = fact.outcome
          yield* update(
            download.state,
            (state): Model.DownloadState =>
              state.status._tag !== "InProgress" ? state : outcome._tag === "Completed"
                ? { status: { _tag: "Completed" }, path: outcome.path }
                : { ...state, status: { _tag: "Canceled" } }
          )
          return
        }
        case "ObligationOpened": {
          // Who decides is chosen now, in order with the registrations folded before it
          if (fact.subject._tag === "PausedRequest") {
            const paused = fact.subject
            handed.add(paused.request)
            const owner = ownerOfReported(paused.request, paused.page, paused.context)
            const initiator = paused.request.initiator
            if (initiator._tag === "Document" && Option.isSome(initiator.navigation)) {
              const entry = requested(
                initiator.navigable,
                initiator.navigation.value,
                paused.request.hop,
                paused.request.url
              )
              if (entry !== undefined) {
                // A response or a challenge paused carries the response it paused at
                if (Option.isSome(paused.response)) {
                  entry.status = Option.some(paused.response.value.status)
                }
                entry.paused = Option.some({ route: Option.none() })
                entry.pausedBy = fact.obligation
                pausedNavigations.set(fact.obligation, entry)
              }
            }
            const routes = [
              ...(Option.isSome(owner.page) ? [...owner.page.value.state.getUnsafe().routes].reverse() : []),
              ...(Option.isSome(owner.context) ? [...owner.context.value.state.getUnsafe().routes].reverse() : [])
            ].filter((route) => route.phase === paused.phase)
            Queue.offerUnsafe(obligations, {
              _tag: "PausedRequest",
              obligation: fact.obligation,
              paused,
              owner,
              routes
            })
            return
          }
          if (fact.subject._tag === "FileChooser") {
            const chooser = fact.subject
            const page = pageOf(chooser.navigable)
            if (Option.isSome(page)) Events.publish(page.value.events.fileChooser, chooser)
            const context = Option.map(page, (page) => page.contextEntry)
            Queue.offerUnsafe(obligations, {
              _tag: "FileChooser",
              obligation: fact.obligation,
              chooser,
              page,
              handler: Option.flatMap(
                page,
                (page) => Option.fromUndefinedOr(page.state.getUnsafe().chooserHandlers.at(-1))
              ),
              context,
              owned: Option.exists(context, (context) => context.state.getUnsafe().settings.owned)
            })
            return
          }
          if (fact.subject._tag !== "Prompt") {
            return
          }
          const prompt = fact.subject
          prompts.set(prompt.prompt, prompt)
          const page = Option.fromNullishOr(pages.get(prompt.page))
          if (Option.isSome(page)) {
            Events.publish(page.value.events.dialog, prompt)
            yield* update(page.value.state, (state) => ({ ...state, dialog: Option.some(prompt) }))
            yield* updateOpen(page.value, (open) => ({
              ...open,
              prompt: Option.some({ id: prompt.prompt, kind: prompt.kind, blocking: "confirmed" })
            }))
          }
          const context = Option.map(page, (page) => page.contextEntry)
          Queue.offerUnsafe(obligations, {
            _tag: "Prompt",
            obligation: fact.obligation,
            prompt,
            page,
            handler: Option.flatMap(
              page,
              (page) => Option.fromUndefinedOr(page.state.getUnsafe().promptHandlers.at(-1))
            ),
            context,
            policy: Option.flatMap(context, (context) => context.state.getUnsafe().settings.policy)
          })
          return
        }
        case "ObligationEnded": {
          // The browser ended it, as when its request failed: its navigation is no longer paused
          unpause(fact.obligation)
          return
        }
        case "PromptClosed": {
          const prompt = prompts.get(fact.prompt)
          const decidedBy = fact.outside === true
            ? { _tag: "Outside" as const }
            : deciders.get(fact.prompt) ?? { _tag: "Outside" }
          prompts.delete(fact.prompt)
          deciders.delete(fact.prompt)
          const page = prompt === undefined ? undefined : pages.get(prompt.page)
          if (prompt !== undefined && page !== undefined) {
            publish(
              ownerOfPage(Option.some(page)),
              { prompt, outcome: fact.outcome, decidedBy, at: Adapter.now() },
              (events) => events.dialogClose,
              (events) => events.dialogClose
            )
            yield* update(page.state, (state) => ({ ...state, dialog: Option.none() }))
            yield* updateOpen(page, (open) => ({ ...open, prompt: Option.none(), undecided: Option.none() }))
          }
          return
        }
        default:
          return
      }
    })

  const loseConnection = Effect.fnUntraced(function*(reason: Target.CloseReason) {
    if (Deferred.isDoneUnsafe(lost)) return
    for (const hop of Array.from(issued.keys())) settleIssued(hop, { _tag: "Withdrawn", targetClosed: true })
    fulfilledEarly.clear()
    continuedEarly.clear()
    adoptedHops.clear()
    for (const page of Array.from(pages.values())) yield* endPage(page, reason)
    for (const document of Array.from(documents.keys())) yield* endDocument(document, reason)
    for (const worker of Array.from(workers.values())) yield* endWorker(worker, reason)
    for (const connection of Array.from(connections.values())) yield* endConnection(connection, reason)
    for (const each of Array.from(contexts.values())) yield* endContext(each, reason)
    contexts.clear()
    for (const entry of navigations.values()) {
      yield* Deferred.succeed(entry.outcome, { _tag: "Failed", error: "connection lost", errorDocument: Option.none() })
    }
    for (const hop of hops.values()) {
      Deferred.doneUnsafe(hop.sentKnown, Effect.void)
      Deferred.doneUnsafe(
        hop.end,
        Effect.succeed({
          _tag: "Failed",
          error: "connection lost",
          requestHeadersBytes: Option.none(),
          responseHeadersBytes: Option.none(),
          connectionLost: true,
          canceled: false,
          at: Adapter.now()
        })
      )
    }
    yield* Deferred.succeed(lost, undefined)
  })

  // ── Commands ──

  /** A registration for the scope: added as a command, and removed as one when the scope closes. */
  const scoped = (add: Effect.Effect<void>, remove: Effect.Effect<void>): Effect.Effect<void, never, Scope.Scope> =>
    Effect.acquireRelease(apply(add), () => apply(remove))

  const committedStorage = (
    listener: Model.StorageSourceObserver,
    page: Model.PageEntry,
    state: Model.PageState,
    fact: Extract<Adapter.Fact, { _tag: "DocumentCommitted" }>
  ) => {
    const origin = fact.url.startsWith("file:") ? "file://" : fact.origin
    listener.origins.set(fact.navigable, origin)
    const chain = [origin]
    let current = fact.navigable
    while (current !== page.id) {
      const parent = state.frames.find((frame) => frame.id === current)?.parent
      if (parent === undefined) return
      const origin = listener.origins.get(parent)
      if (origin === undefined) return
      chain.unshift(origin)
      current = parent
    }
    listener.observe(chain, false, page)
  }

  const self: Fold = {
    sink: (fact) => apply(fold(fact)),
    observeStorageSources: (context, observe) => {
      const observer: Model.StorageSourceObserver = { observe, origins: new Map() }
      return scoped(
        Effect.sync(() => {
          context.storageSources = observer
        }),
        // One that replaced it stays
        Effect.sync(() => {
          if (context.storageSources === observer) delete context.storageSources
        })
      )
    },
    obligations,
    pages: pageList,
    contexts: contextList,
    touchContexts: apply(Effect.suspend(() => update(contextList, (list) => [...list]))),
    page: (id) => Option.fromNullishOr(pages.get(id)),
    document: (id) => Option.fromNullishOr(documents.get(id)),
    documentOf,
    realmStamp: () => realmStamp,
    response: (hop) => responses.get(canonicalHop(hop)),
    hop: (hop) => hops.get(canonicalHop(hop)),
    issuedHop: (hop) => Option.fromUndefinedOr(issued.get(hop)),
    handedOut: (request) => {
      handed.add(request)
    },
    observedHop: (request) =>
      Option.filter(
        hops.get(canonicalHop(request.hop)),
        (hop) => hop.request === request || handed.has(request)
      ),
    fulfilled: (id, fulfillment) => {
      const target = canonicalHop(id)
      const hop = hops.get(target)
      if (Option.isSome(hop)) {
        hop.value.fulfilled = fulfillment
        return
      }
      if (Option.isNone(fulfillment) || Deferred.isDoneUnsafe(lost) || !issued.has(target)) {
        fulfilledEarly.delete(target)
        return
      }
      fulfilledEarly.set(target, fulfillment.value)
      if (fulfilledEarly.size > maxHops) fulfilledEarly.delete(fulfilledEarly.keys().next().value!)
    },
    lost,
    context: (id, isDefault, created) => apply(ensureContext(id, isDefault, created)),
    configure: (context, settings) => apply(update(context.state, (state) => ({ ...state, settings }))),
    navigation: (id) =>
      apply(Effect.sync(() => {
        awaited.set(id, (awaited.get(id) ?? 0) + 1)
        hold(id)
        return navigation(id)
      })),
    // Releases one caller's hold, and drops the navigation once nothing holds it: another caller or a command in
    // flight that still holds it keeps all of it
    forget: (id) =>
      apply(Effect.sync(() => {
        const waiting = awaited.get(id) ?? 0
        if (waiting > 0) {
          if (waiting > 1) awaited.set(id, waiting - 1)
          else awaited.delete(id)
          release(id)
        }
        if (holds.has(id)) return
        navigations.delete(id)
        progress.delete(id)
      })),
    progress: progressGet,
    latestNavigation: (navigable) => Option.fromUndefinedOr(reportsIn.get(navigable)?.latest?.navigation),
    reportedNavigations: (navigable) => {
      const reports = reportsIn.get(navigable)
      return reports === undefined ? [] : [reports.previous, reports.latest].filter((each) => each !== undefined)
    },
    reportedSequence: () => reportedSequence,
    navigationCommand: (navigable) => {
      if (!known(navigable)) return { overlapped: () => true, end: () => {} }
      const reports = reportsOf(navigable)
      const already = reports.inFlight > 0
      const sentBefore = reports.sent
      // In flight before the bound is applied, so the trim can't drop the reports this command reads
      reports.inFlight++
      reports.sent++
      trimReports(navigable)
      const command: { first: PageNavigation.Id | undefined } = { first: undefined }
      reports.commands.add(command)
      let ended = false
      return {
        overlapped: () => already || reports.sent - sentBefore > 1,
        end: () => {
          if (ended) return
          ended = true
          reports.inFlight--
          reports.commands.delete(command)
          if (command.first !== undefined) release(command.first)
          trimReports()
        }
      }
    },
    routeAsked: (obligation, route) => {
      const entry = pausedEntry(obligation)
      if (entry !== undefined && entry.pausedBy === obligation) entry.paused = Option.some({ route })
    },
    pauseDecided: (obligation, route, decided) => {
      const entry = pausedEntry(obligation)
      if (entry !== undefined && entry.pausedBy === obligation) entry.paused = Option.some({ route, decided })
    },
    requestDecided: unpause,
    guardVerdict: (token) =>
      apply(Effect.sync(() => {
        const verdict = Deferred.makeUnsafe<string | null>()
        guards.set(token, verdict)
        return verdict
      })),
    forgetGuard: (token) =>
      apply(Effect.sync(() => {
        guards.delete(token)
        reports.delete(token)
      })),
    guardReports: (token) =>
      apply(Effect.sync(() => {
        const seen: Array<string> = []
        reports.set(token, seen)
        return seen
      })),
    register: (page, key, handler) =>
      scoped(
        update(page.state, (state) => ({ ...state, [key]: [...state[key], handler] })),
        update(page.state, (state) => ({ ...state, [key]: state[key].filter((each) => each !== handler) }))
      ),
    route: (owner, route) => {
      const state = owner.state as Readable.Readable<{ readonly routes: ReadonlyArray<Model.RouteEntry> }>
      return scoped(
        update(state, (state) => ({ ...state, routes: [...state.routes, route] })),
        update(state, (state) => ({ ...state, routes: state.routes.filter((each) => each !== route) }))
      )
    },
    grant: (context, grant) =>
      scoped(
        update(context.state, (state) => ({ ...state, grants: [...state.grants, grant] })),
        update(context.state, (state) => ({ ...state, grants: state.grants.filter((each) => each !== grant) }))
      ),
    own: (page, scope) =>
      apply(
        update(page.state, (state) => ({ ...state, owner: Option.some(scope) })).pipe(
          Effect.andThen(passOwner(page))
        )
      ),
    reown: (page, scope) => apply(update(page.state, (state) => ({ ...state, owner: Option.some(scope) }))),
    stayed: (page) => apply(update(page.state, (state) => ({ ...state, stayed: state.stayed + 1 }))),
    undecided: (page, prompt) =>
      apply(updateOpen(page, (open) =>
        Option.isSome(open.prompt) && open.prompt.value.id === prompt.prompt
          ? { ...open, undecided: Option.some({ kind: prompt.kind, text: prompt.message }) }
          : open)),
    continued: (hop, request) =>
      apply(Effect.gen(function*() {
        const target = canonicalHop(hop)
        const found = hops.get(target)
        if (Option.isSome(found)) {
          return yield* update(found.value.state, (state) => ({ ...state, continued: Option.some(request) }))
        }
        if (!issued.has(target)) return
        continuedEarly.set(target, request)
        if (continuedEarly.size > maxHops) continuedEarly.delete(continuedEarly.keys().next().value!)
      })),
    autoResolved: (owner, event) =>
      apply(
        Effect.sync(() => publish(owner, event, (events) => events.autoResolution, (events) => events.autoResolution))
      ),
    handledPrompt: (page, event) => apply(Effect.sync(() => Events.publish(page.events.handledDialog, event))),
    deciding: (prompt, decider) =>
      apply(Effect.sync(() => {
        if (decider === undefined) deciders.delete(prompt)
        else if (prompts.has(prompt)) deciders.set(prompt, decider)
      })),
    reportConnection: (realm, fact) => apply(reportConnection(realm, fact)),
    realmPage: (realm) => realmOwners.get(realm)?.page ?? Option.none(),
    loseConnection: (reason) => apply(loseConnection(reason))
  }
  return self
})
