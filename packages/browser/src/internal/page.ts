/**
 * Pages (API.md, Pages). Built: the state (`status`, `url`, `frames`, `workers`, `closed`), the
 * queries and `frame`, `goto`, `reload`, `back` and `forward`, `title`, `readHtml`, `snapshot`, `screenshot`, `pdf`,
 * origin storage, evaluation, the declarations, `activate`, `close`, the keyboard and mouse,
 * `inspect`, `control` and `capability`.
 *
 * Every handle for a page shares its observe members (`observeMembers`). A page the connection controls for its life
 * has one `Page`; any other page has an observed handle, and `inspect` and `control` make handles under a grant,
 * whose other members `Access.guard` checks.
 *
 * A navigation resolves at commit, with the outcome the adapter reports for the navigation it started, or with
 * the readiness `waitUntil` asks for of the document it committed, all under one deadline; a navigation with
 * no outcome by then is `Timeout{postcondition}` (CONCEPTS.md §4), whose hint names the furthest stage the model saw
 * of it (`navigationHint`).
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Hash from "effect/Hash"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import { pipeArguments } from "effect/Pipeable"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Deadline from "../Deadline.ts"
import * as Diagnostics from "../Diagnostics.ts"
import type * as JSHandle from "../JSHandle.ts"
import type * as Locator from "../Locator.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import * as Page from "../Page.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import * as Reason from "../Reason.ts"
import type * as Route from "../Route.ts"
import type * as ScriptTag from "../ScriptTag.ts"
import type * as Snapshot from "../Snapshot.ts"
import type * as StyleTag from "../StyleTag.ts"
import * as Target from "../Target.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"
import * as Access from "./access.ts"
import type * as Adapter from "./adapter.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as Bindings from "./bindings.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Capabilities from "./capabilities.ts"
import * as Captures from "./captures.ts"
import * as Clock from "./clock.ts"
import * as Devices from "./devices.ts"
import * as Emulation from "./emulation.ts"
import * as Evaluation from "./evaluation.ts"
import * as ExpectSource from "./expectSource.ts"
import * as FrameImpl from "./frame.ts"
import * as FunctionSource from "./functionSource.ts"
import * as Guarded from "./guarded.ts"
import * as Handles from "./handles.ts"
import * as InitScripts from "./initScripts.ts"
import * as LocatorImpl from "./locator.ts"
import * as LocatorHandlers from "./locatorHandlers.ts"
import type * as LocatorOwner from "./locatorOwner.ts"
import type * as Model from "./model.ts"
import * as Navigated from "./navigated.ts"
import * as Navigation from "./navigation.ts"
import * as NavigationOptions from "./navigationOptions.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import * as Routes from "./routes.ts"
import * as Runtime from "./runtime.ts"
import * as Snapshots from "./snapshot.ts"
import * as Storage from "./storage.ts"
import * as Tags from "./tags.ts"
import * as Urls from "./urls.ts"
import * as Watchable from "./watchable.ts"
import * as WebSocketObservations from "./webSocketObservations.ts"
import * as WebSocketRoutes from "./webSocketRoutes.ts"

const PageTypeId = "~@usestrider/browser/Page"

const opened = ({ status }: Model.PageState): Option.Option<Page.Status> =>
  status._tag === "Opening"
    ? Option.none()
    : Option.some(
      status._tag === "Open"
        ? { _tag: "Open", url: status.url, document: status.document, prompt: status.prompt }
        : { _tag: "Closed", reason: status.reason }
    )

/** Whether the page was attached while already running and hasn't answered its setup, which hasn't failed. */
const unansweredPage = (entry: Model.PageEntry) => ({ failed, status }: Model.PageState) =>
  entry.running && status._tag === "Opening" && failed === undefined

/** Whether workers the page had as it was attached to wait on it, or on a frame of it, that hasn't answered. */
const unansweredWorkers = (entry: Model.PageEntry) => (state: Model.PageState) =>
  state.workersPending === true &&
  (unansweredPage(entry)(state) || state.frames.some((frame) => frame.running === true))

const pageEnded = ({ status }: Model.PageState): Option.Option<Target.CloseReason> =>
  status._tag === "Closed" ? Option.some(status.reason) : Option.none()

/** A page's frame tree, from the model's: each frame under its parent, in the order they were added. */
const frameTree = (page: Target.NavigableId, state: Model.PageState): Page.FrameTree => {
  const children = (parent: Target.NavigableId): ReadonlyArray<Page.FrameTree> =>
    state.frames.filter((frame) => frame.parent === parent).map((frame) => ({
      id: frame.id,
      url: frame.url,
      name: frame.name,
      children: children(frame.id)
    }))
  // No backend reports the page's own name, which is its document's `window.name`
  return { id: page, url: state.status.url, name: Option.none(), children: children(page) }
}

const pageError = (operation: string, reason: Page.PageErrorReason, id: Diagnostics.OperationId) =>
  Redaction.withReasonMessage(new Page.PageError({ operation, reason, diagnostics: Operation.diagnostics(id) }))

/** What any handle for a page is made from: its runtime and entry, and how it gains access. */
export interface ObservedOwner {
  readonly runtime: Runtime.Runtime
  readonly entry: Model.PageEntry
  /** `inspect` and `control`: a grant for the caller's scope, or the page itself when it is controlled for life. */
  readonly upgrade: (level: "inspect" | "control") => Effect.Effect<Page.Page, Page.PageError, Scope.Scope>
}

export interface PageOwner extends ObservedOwner {
  readonly context: UserContext.UserContext
  /** The grant the handle was made under; `None` for a page controlled for its whole life. */
  readonly grant: Option.Option<Access.Grant>
}

/** A page's observe members: its state and `closed`, `inspect` and `control`, and its identity. */
const observeMembers = (owner: ObservedOwner) => {
  const { entry, runtime } = owner
  return {
    [PageTypeId]: PageTypeId as typeof PageTypeId,
    id: entry.id,
    status: Watchable.make({
      ref: entry.state,
      project: opened,
      unanswered: unansweredPage(entry),
      ended: pageEnded,
      target: { _tag: "Page", id: entry.id },
      operation: "Page.status.waitFor"
    }),
    url: ExpectSource.mark(
      Watchable.make({
        ref: entry.state,
        project: ({ status }: Model.PageState) => status._tag === "Opening" ? Option.none() : Option.some(status.url),
        unanswered: unansweredPage(entry),
        ended: pageEnded,
        target: { _tag: "Page", id: entry.id },
        operation: "Page.url.waitFor"
      }),
      "SourceURL"
    ),
    frames: Watchable.make({
      ref: entry.state,
      project: (state: Model.PageState) => Option.some(frameTree(entry.id, state)),
      ended: pageEnded,
      target: { _tag: "Page", id: entry.id },
      operation: "Page.frames.waitFor"
    }),
    workers: Watchable.make({
      ref: entry.state,
      project: (state: Model.PageState) =>
        state.workersPending ? Option.none() : Option.some(state.workers.map(runtime.worker)),
      unanswered: unansweredWorkers(entry),
      ended: () => Option.none(),
      target: { _tag: "Page", id: entry.id },
      operation: "Page.workers.waitFor"
    }),
    closed: Deferred.await(entry.closed),
    inspect: owner.upgrade("inspect") as Effect.Effect<Page.ReadonlyPage, Page.PageError, Scope.Scope>,
    control: owner.upgrade("control"),
    [Equal.symbol](that: unknown) {
      return Page.isPage(that) && that.id === entry.id
    },
    [Hash.symbol]() {
      return Hash.string(entry.id)
    },
    pipe() {
      return pipeArguments(this, arguments)
    },
    toString() {
      return `Page(${entry.id})`
    },
    toJSON() {
      return { _id: "Page", id: entry.id }
    },
    [Inspectable.NodeInspectSymbol]() {
      return { _id: "Page", id: entry.id }
    }
  }
}

/** A page the connection observes: its state, its events, and the upgrades. */
export const observed = (owner: ObservedOwner): Page.ObservedPage => {
  const page: Page.ObservedPage = observeMembers(owner)
  Handles.registerPage(page, { runtime: owner.runtime, entry: owner.entry, grant: Option.none() })
  return page
}

/** The realm an evaluation runs in, and the document it was found in, where known. */
export interface Realm {
  readonly realm: Target.RealmId
  readonly document: Option.Option<Target.DocumentId>
}

/**
 * What runs a navigation or an evaluation in one navigable of a page: the page's own, or one of its frames. `ended`
 * fails once the navigable is gone, and `error` makes the operation's own error from a reason.
 */
export interface Driven<E> {
  readonly runtime: Runtime.Runtime
  readonly entry: Model.PageEntry
  readonly navigable: Target.NavigableId
  readonly ended: Effect.Effect<never, Target.TargetGone>
  readonly error: (operation: string, reason: Page.PageErrorReason, id: Diagnostics.OperationId) => E
  readonly attributes: Readonly<Record<string, string>>
  /**
   * The realm of a world in the navigable's current document, with that document where the navigable says which
   * it was, for `gone`.
   */
  readonly realm: (
    world: Adapter.World,
    id: Diagnostics.OperationId,
    at: MonotonicInstant.MonotonicInstant
  ) => Effect.Effect<Realm, Evaluation.Failure>
  /** What a deadline before the call says the navigable had: "page" or "frame". */
  readonly noun: string
  /** Run first: whether the handle's access still holds. */
  readonly check: Effect.Effect<void, Target.TargetGone | E>
  /**
   * Waits, before a navigation is sent, for a navigable that hasn't answered since Strider attached. Absent for a
   * page, which the adapter waits for.
   */
  readonly answered?: Effect.Effect<void> | undefined
  /**
   * What a realm's end means for this navigable, when an evaluation fails because its realm went away: a frame's
   * removal, rather than its document's. `document` is the one this call's realm was found in. Absent for a page,
   * whose realm errors stand as they are.
   */
  readonly gone?:
    | ((
      error: Target.TargetGone,
      document: Option.Option<Target.DocumentId>
    ) => Effect.Effect<Target.TargetGone, Deadline.Timeout>)
    | undefined
}

/** Runs a page operation once its readiness options are valid. */
const withWaitUntil = <A, E, R>(
  operation: string,
  options: { readonly waitUntil?: PageNavigation.LoadState | undefined } | undefined,
  fallback: PageNavigation.LoadState,
  run: (waitUntil: PageNavigation.LoadState) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | Page.PageError, R> => {
  const waitUntil = NavigationOptions.readinessOptions(options, fallback)
  return waitUntil instanceof Reason.InvalidInput
    ? Effect.fail(pageError(operation, waitUntil, Operation.idNow()))
    : run(waitUntil)
}

/** Why a `goto` URL didn't parse, formatted under the active diagnostics preset. */
export const invalidGotoUrl = (
  url: unknown,
  base: string | undefined,
  preset: Diagnostics.Preset
): Reason.InvalidInput =>
  new Reason.InvalidInput({
    input: "url",
    expected: base === undefined
      ? "an absolute URL"
      : `a URL, absolute or relative to ${Redaction.describeUrl(base, preset, "the context's baseURL")}`,
    hint: base === undefined
      ? `${Redaction.describeUrl(url, preset)} doesn't parse; a context's baseURL would resolve a relative one`
      : `${Redaction.describeUrl(url, preset)} doesn't parse`
  })

/** Why a `goto` `referer` didn't parse, formatted under the active diagnostics preset. */
export const invalidReferer = (referer: unknown, preset: Diagnostics.Preset): Reason.InvalidInput =>
  new Reason.InvalidInput({
    input: "referer",
    expected: "an absolute URL",
    hint: `${Redaction.describeUrl(referer, preset)} doesn't parse as one`
  })

/**
 * Why a navigation had no outcome by the deadline: the furthest stage the browser reported of it, under `preset`.
 * A paused request is the furthest, since nothing goes on until a decision; then its response, its request, and its
 * start.
 */
export const navigationHint = (
  progress: Option.Option<Model.NavigationProgress>,
  now: MonotonicInstant.MonotonicInstant,
  preset: Diagnostics.Preset
): string => {
  // Nothing kept of it isn't proof nothing happened: the record may have been dropped
  if (Option.isNone(progress)) {
    return "The navigation had no outcome before the deadline, and none of its stages was kept"
  }
  const { ended, paused, request, started, status } = progress.value
  const where = Option.isSome(request)
    ? Option.some(request.value.url)
    : Option.map(started, (url): string => url)
  const to = Option.match(where, {
    onNone: () => "The navigation",
    onSome: (url) => `The navigation to ${Redaction.describeUrl(url, preset)}`
  })
  // The browser reported its end, as it can before the command's reply
  if (ended !== undefined) {
    const unanswered = "but the browser didn't answer the navigation before the deadline"
    switch (ended.document) {
      case "new":
        return `${to} committed a document, ${unanswered}`
      case "same":
        return `${to} stayed in its document (${ended.outcome}), ${unanswered}`
      case "error":
        return `${to} failed and committed an error page, ${unanswered}`
      case "none":
        return `${to} ended (${ended.outcome}) without a document, ${unanswered}`
    }
  }
  if (Option.isSome(request)) {
    const url = Redaction.describeUrl(request.value.url, preset)
    if (Option.isSome(paused)) {
      const { decided, route } = paused.value
      if (decided === "default") {
        return Option.match(route, {
          onNone: () =>
            `The navigation's request to ${url} was paused, and no route decided it; the browser hadn't applied the default by the deadline`,
          onSome: (pattern) =>
            `The navigation's request to ${url} was decided by the route for ${
              Redaction.routePattern(pattern, preset)
            }, but the browser refused that decision and hadn't applied the default by the deadline`
        })
      }
      return Option.match(route, {
        onNone: () => `The navigation's request to ${url} was paused, and no route was asked about it by the deadline`,
        onSome: (pattern) =>
          decided === "route"
            ? `The navigation's request to ${url} was decided by the route for ${
              Redaction.routePattern(pattern, preset)
            }, but the browser hadn't applied the decision by the deadline`
            : `The navigation's request to ${url} was paused, and the route for ${
              Redaction.routePattern(pattern, preset)
            } hadn't decided it by the deadline`
      })
    }
    if (Option.isSome(status)) {
      return `The navigation's request to ${url} was answered with ${status.value}, but no document committed before the deadline`
    }
    const ago = Math.max(0, Math.round((now - request.value.sent) / 1e6))
    return `The navigation's request to ${url} was sent ${ago} ms before the deadline, and no response came`
  }
  if (Option.isSome(started)) return `${to} started, but sent no request before the deadline`
  return "The navigation had no outcome before the deadline, and none of its stages was kept"
}

/**
 * The navigation a navigation command still unanswered started, where nothing else could have: the one navigation
 * first reported in its frame since the command was sent, when it was the only one and was first seen going to
 * `expected`, compared without the fragment a request never carries. None for a command with no URL to compare, as a
 * traversal's. The caller also checks that no other navigation command was in flight in the frame meanwhile; no
 * backend's protocol ties a navigation to its command before the reply, so a navigation that passes both checks
 * could still be the page's own, started at the same URL.
 */
export const commandsNavigation = (
  since: ReadonlyArray<Model.ReportedNavigation>,
  expected: Option.Option<string>
): Option.Option<PageNavigation.Id> => {
  if (Option.isNone(expected) || since.length !== 1) return Option.none()
  const comparable = (raw: string) => Urls.sent(URL.parse(raw)?.href ?? raw)
  return comparable(since[0]!.url) === comparable(expected.value) ? Option.some(since[0]!.navigation) : Option.none()
}

/** The URL of a page's or a frame's current document, if it has one. */
const documentUrl = Effect.fnUntraced(function*(model: Model.Model, navigable: Target.NavigableId) {
  const id = yield* model.documentOf(navigable)
  if (Option.isNone(id)) return Option.none<string>()
  const document = model.document(id.value)
  return Option.isSome(document) ? Option.some<string>((yield* document.value.state.get).url) : Option.none<string>()
})

/**
 * Waits for a navigation the adapter started, then for `waitUntil` on the document it committed. A frame's
 * navigation that its frame's removal ended, before or after it committed, fails with the frame's removal.
 */
export const navigateIn = <E>(
  target: Driven<E>,
  operation: string,
  url: Option.Option<Url.Url>,
  start: (
    id: Diagnostics.OperationId,
    outcomeScope: Scope.Scope
  ) => Effect.Effect<Option.Option<PageNavigation.Id>, Target.TargetGone | E | Deadline.Timeout>,
  waitUntil: PageNavigation.LoadState,
  accept: ReadonlyArray<typeof NavigationOptions.GotoAccept.Type> = [],
  reloads = false
) => {
  const model = target.runtime.model
  return Effect.gen(function*() {
    yield* target.check
    const record = yield* Operation.record
    const id = record.id
    const budget = record.budget
    if (target.answered !== undefined) yield* record.bound(target.answered)
    const preset = yield* Diagnostics.CurrentPreset
    // The furthest stage the browser reported of a navigation, read at the deadline
    const stageOf = (navigation: PageNavigation.Id): Operation.TimeoutHint => {
      const progress = model.progress(navigation)
      const now = record.clock.now()
      return {
        preset,
        values: { local: navigationHint(progress, now, "local"), strict: navigationHint(progress, now, "strict") }
      }
    }
    // The command that starts it is bounded too: a browser that never answers it can't keep the caller waiting.
    // Chromium and Firefox answer only once the response comes, and nothing before the reply ties a navigation to
    // the command, so a navigation reported in the frame meanwhile is named only where nothing else Strider sent
    // could have started it (`commandsNavigation`)
    // Where the command should go: a goto's URL, or the document a reload reloads; a traversal's is unknown
    const reloaded = reloads ? yield* documentUrl(model, target.navigable) : Option.none<string>()
    const expected = Option.isSome(url) ? Option.some<string>(url.value) : reloaded
    const before = model.reportedSequence()
    // Registered with its end as the release, so an interruption as it starts can't leave it in flight; the reply
    // ends it earlier, and ending it twice does nothing
    const command = yield* Effect.acquireRelease(
      Effect.sync(() => model.navigationCommand(target.navigable)),
      (command) => Effect.sync(command.end)
    )
    const unanswered = (): Operation.TimeoutHint => {
      const since = model.reportedNavigations(target.navigable).filter((each) => each.sequence > before)
      const own = command.overlapped() ? Option.none() : commandsNavigation(since, expected)
      // Its stages, where they were kept: a navigation named with none would be named for nothing
      return Option.isSome(own) && Option.isSome(model.progress(own.value))
        ? stageOf(own.value)
        : Option.some(
          // A traversal is also waited for after the browser's reply, until it shows which frame it moved
          Option.isNone(url) && !reloads
            ? "The browser didn't show what the traversal did before the deadline; it may have started"
            : "The browser didn't answer the navigation before the deadline; it may have started"
        )
    }
    record.markSent()
    const started = yield* record.bound(
      record.waitingOn(unanswered, start(id, yield* Effect.scope)).pipe(Effect.ensuring(Effect.sync(command.end))),
      unanswered
    )
    if (Option.isNone(started)) return Option.none<PageNavigation.PageNavigation>()
    record.markConfirmed()
    // Awaiting it holds what the model keeps of it; the hold is released with this scope, interrupted or not
    const navigation = yield* Effect.acquireRelease(model.navigation(started.value), () => model.forget(started.value))
    // A page's traversal can move only a frame of it, whose removal ends the wait with no outcome
    const frameRemoved = Deferred.await(navigation.removed).pipe(
      Effect.andThen(Effect.suspend(() =>
        navigation.navigable === target.navigable
          ? Effect.never
          : Effect.succeed<Model.NavigationOutcome>({ _tag: "FrameRemoved" })
      ))
    )
    const outcome = yield* record.bound(
      Effect.raceFirst(Deferred.await(navigation.outcome), frameRemoved),
      () => stageOf(started.value)
    )
    const frame = navigation.navigable ?? target.navigable
    // Where it ended: the document's URL, which a same-document navigation set, or where it was going
    const document = "document" in outcome ? model.document(outcome.document) : Option.none()
    // A document already replaced is gone: then the URL it had as the navigation ended, which follows redirects, or
    // else the one asked for, or the one the navigation started for
    const at = Option.isSome(document)
      ? (yield* document.value.state.get).url
      : "document" in outcome && navigation.endedUrl !== undefined
      ? navigation.endedUrl
      : Option.getOrElse(url, () => navigation.url ?? Urls.reported(""))
    const detached = Effect.gen(function*() {
      // A frame of the page that went without `removed` went with the page, whose end says why (`target.ended`)
      if (frame !== target.navigable && !(yield* Deferred.isDone(navigation.removed))) {
        return yield* record.bound(Effect.never, () => stageOf(started.value))
      }
      return yield* Effect.fail(
        new Target.TargetGone({
          target: { _tag: "Frame", id: frame },
          reason: new Target.FrameDetached({}),
          diagnostics: Operation.diagnostics(id)
        })
      )
    })
    if (outcome._tag === "FrameRemoved" || (yield* Navigated.left(model, target.entry, frame, outcome))) {
      return yield* detached
    }
    const result = yield* Navigation.settle(
      model,
      operation,
      started.value,
      target.entry.id,
      frame,
      url,
      at,
      outcome,
      id,
      accept
    ).pipe(Effect.mapError((error) => target.error(operation, error.reason, id)))
    const reached = yield* Navigated.reached(model, result, waitUntil, Option.some(budget.at))
    if (reached._tag === "Deadline") {
      const hint = result._tag === "Restored"
        ? "The page was restored but wasn't brought up to date in time"
        : `The document committed but didn't reach ${waitUntil}`
      return yield* Effect.fail(record.timeout(Option.some(hint)))
    }
    if (yield* Navigated.detached(model, target.entry, result, reached)) return yield* detached
    return Option.some(result)
  }).pipe(
    Effect.scoped,
    Effect.raceFirst(target.ended),
    Operation.named(operation, {
      attributes: {
        ...target.attributes,
        "browser.navigation.wait_until": waitUntil,
        ...(Option.isSome(url) ? { "url.full": url.value } : {})
      }
    })
  )
}

/**
 * Calls a function in a world of the navigable's current document: the caller's isolated world, or the main world
 * with user activation inside `Page.withUserGesture`.
 */
export const evaluateIn = <E, B, R>(
  target: Driven<E>,
  operation: string,
  world: Adapter.World,
  fn: Function,
  args: ReadonlyArray<unknown>,
  result: "value" | "handle",
  then: (realm: Target.RealmId, value: Adapter.RemoteValue) => Effect.Effect<B, Evaluation.Failure, R>
): Effect.Effect<B, E | Target.TargetGone | Deadline.Timeout, R> =>
  Effect.gen(function*() {
    const runtime = target.runtime
    yield* target.check
    const record = yield* Operation.record
    const id = record.id
    const budget = record.budget
    const gesture = world._tag === "Main" && (yield* Effect.service(Page.UserGesture))
    const declaration = FunctionSource.declaration(fn)
    // This call's document, for what its realm's end means
    let document = Option.none<Target.DocumentId>()
    return yield* Effect.gen(function*() {
      const tried = new Set<Target.RealmId>()
      let lastFailure: Evaluation.Failure | undefined = undefined
      let serialized: { readonly values: ReadonlyArray<Adapter.LocalValue>; readonly hasHandles: boolean } | undefined =
        undefined
      while (true) {
        const found = yield* target.realm(world, id, budget.at)
        const realm = found.realm
        document = found.document
        if (tried.has(realm)) return yield* Effect.fail(lastFailure!)
        serialized ??= yield* Evaluation.toLocalWithHandles(args, realm)
        const { hasHandles, values } = serialized
        const group = yield* Evaluation.groupFor(runtime, realm, result)
        // The call is on its way: a deadline after it can't say the function didn't run
        const attempted = yield* Evaluation.call(runtime, {
          dispatch: record,
          realm,
          functionDeclaration: declaration,
          arguments: values,
          result,
          group,
          userActivation: gesture,
          page: Option.some(target.entry),
          at: budget.at,
          id
        }).pipe(
          Effect.map((value) => ({ _tag: "Ok" as const, value })),
          Effect.catch((failure) => {
            if (
              failure._tag === "Gone" &&
              failure.unsent === true &&
              failure.error.target._tag === "Realm" &&
              !hasHandles
            ) {
              tried.add(realm)
              lastFailure = failure
              return Effect.succeed({ _tag: "Retry" as const })
            }
            return Effect.fail(failure)
          })
        )
        if (attempted._tag === "Ok") return yield* then(realm, attempted.value)
      }
    }).pipe(
      Effect.mapError((failure) =>
        failure._tag === "Gone"
          ? failure.error
          : failure._tag === "Deadline"
          ? (() => {
            const timeout = record.timeout(Option.some(
              record.dispatch._tag === "MayHaveBeenSent"
                ? `The ${target.noun} didn't answer before the deadline; the function may still be running`
                : failure.hint ?? `The ${target.noun} had no document to evaluate in before the deadline`
            ))
            return record.dispatch._tag !== "MayHaveBeenSent" && failure.pendingNavigation === true
              ? Operation.markPendingNavigationTimeout(timeout)
              : timeout
          })()
          : target.error(operation, failure.reason, id)
      ),
      (self) => {
        const gone = target.gone
        return gone === undefined ? self : Effect.catchIf(
          self,
          (error): error is Target.TargetGone => Target.isTargetGone(error),
          (error) => Effect.flatMap(gone(error, document), Effect.fail)
        )
      },
      Effect.annotateSpans({ "browser.evaluation.user_gesture": gesture })
    )
  }).pipe(
    Operation.named(operation, {
      attributes: {
        ...target.attributes,
        "browser.evaluation.world": world._tag === "Main" ? "main" : world.name
      }
    })
  )

export const make = (owner: PageOwner): Page.Page => {
  const { runtime, entry } = owner
  const model = runtime.model
  const adapter = model.adapter
  /** What the page's locators belong to: this page, and the handle their `page` returns. */
  const locatorOwner: LocatorOwner.Owner = { runtime, page: entry, grant: owner.grant, handle: () => handle }
  const queries = LocatorImpl.pageQueries(locatorOwner)
  /** Where the page's declarations apply. */
  const declared: Adapter.DeclarationScope = { _tag: "Page", page: entry.id }

  /** A request to the engine that got no answer, as the page's errors say it. */
  const fromSend = (operation: string, record: Operation.Record) => (failure: Runtime.SendFailure) => {
    if (failure._tag === "Gone") return failure.error
    if (failure._tag === "Reason") return pageError(operation, failure.reason, record.id)
    const timeout = record.timeout(Option.fromUndefinedOr(failure.hint))
    return failure.pendingNavigation === true ? Operation.markPendingNavigationTimeout(timeout) : timeout
  }

  const failure = (operation: string, id: Diagnostics.OperationId, error: Adapter.AdapterError | Deadline.Timeout) => {
    const mapped = Operation.fromAdapter(error, id, runtime.backend)
    return mapped._tag !== "Reason" ? mapped.error : pageError(operation, mapped.reason, id)
  }

  /** The page's own navigable, where its navigations and evaluations run. */
  const self: Driven<Page.PageError> = {
    runtime,
    entry,
    navigable: entry.id,
    ended: Runtime.pageEnded(entry),
    error: pageError,
    attributes: { "browser.page.id": entry.id },
    realm: (world, id, at) =>
      Effect.map(Evaluation.pageRealm(runtime, entry, world, id, at), (realm) => ({ realm, document: Option.none() })),
    noun: "page",
    check: Effect.void
  }

  const page: Page.Page = {
    ...observeMembers(owner),
    ...queries,
    frame: (iframe) => LocatorImpl.pageFrame(locatorOwner, iframe),
    get anyFrame() {
      return LocatorImpl.anyFrameLocator(locatorOwner, [])
    },
    frameById: (id) => FrameImpl.byId(locatorOwner, id),
    get viewportSize() {
      return Effect.gen(function*() {
        const record = yield* Operation.record
        const { id } = record
        const { status } = yield* entry.state.get
        if (status._tag === "Closed") {
          return yield* Effect.fail(
            new Target.TargetGone({
              target: { _tag: "Page", id: entry.id },
              reason: status.reason,
              diagnostics: Operation.diagnostics(id)
            })
          )
        }
        return yield* adapter.viewportSize(entry.id).pipe(
          Effect.mapError((error) => failure("Page.viewportSize", id, error))
        )
      }).pipe(Operation.named("Page.viewportSize", { attributes: { "browser.page.id": entry.id } }))
    },
    get title() {
      return ExpectSource.mark(
        Effect.gen(function*() {
          const record = yield* Operation.record
          const response = yield* Runtime.send(runtime, entry, { op: "title" }, record.id, record.budget.at).pipe(
            Effect.mapError(fromSend("Page.title", record))
          )
          return response._tag === "Title"
            ? response.title
            : yield* Effect.die(new Error(`Page.title: ${response._tag}`))
        }).pipe(Operation.named("Page.title", { attributes: { "browser.page.id": entry.id } })),
        "SourceTitle"
      )
    },
    readHtml: Effect.fnUntraced(
      function*(options?: Page.ReadHtmlOptions | undefined) {
        const record = yield* Operation.record
        const response = yield* Runtime.send(
          runtime,
          entry,
          { op: "html", includeShadow: options?.includeShadow ?? false },
          record.id,
          record.budget.at
        ).pipe(
          Effect.mapError(fromSend("Page.readHtml", record))
        )
        return response._tag === "Read" && typeof response.value === "string"
          ? response.value
          : yield* Effect.die(new Error(`Page.readHtml: ${response._tag}`))
      },
      Operation.named("Page.readHtml", { attributes: { "browser.page.id": entry.id } })
    ),
    snapshot: (options) =>
      Effect.gen(function*() {
        const record = yield* Operation.record
        const taken = yield* Snapshots.take(
          locatorOwner,
          LocatorImpl.locatorOn(locatorOwner),
          null,
          options,
          record.id,
          record.budget.at
        ).pipe(Effect.mapError(fromSend("Page.snapshot", record)))
        return taken._tag === "Taken"
          ? taken.snapshot as Snapshot.Snapshot<Locator.Locator>
          : yield* Effect.die(new Error(`Page.snapshot: ${taken.response._tag}`))
      }).pipe(
        Operation.named("Page.snapshot", {
          attributes: {
            "browser.page.id": entry.id,
            "browser.snapshot.sources": options?.sources ?? "aria+interactivity"
          }
        })
      ),
    screenshot: (options) => Captures.screenshot(runtime, entry, options),
    pdf: (options) => Captures.pdf(runtime, entry, options),
    pdfStream: (options) => Captures.pdfStream(runtime, entry, options),
    localStorage: Storage.originStorage(runtime, entry, "local"),
    sessionStorage: Storage.originStorage(runtime, entry, "session"),
    evaluate: <Args extends ReadonlyArray<unknown>, A>(fn: (...args: Args) => A | Promise<A>, ...args: Args) =>
      evaluateIn(
        self,
        "Page.evaluate",
        Evaluation.isolatedWorld,
        fn,
        args,
        "value",
        (_realm, value) => Evaluation.fromRemote(value)
      ) as Effect.Effect<
        JSHandle.Serialized<A>,
        Page.PageError | Target.TargetGone | Deadline.Timeout
      >,
    capability: (capability, options) => Capabilities.acquire(runtime, entry, capability, options, owner.grant),
    context: owner.context,
    goto: (url, options) => {
      const base = BaseUrl.of(entry)
      const parsed = BaseUrl.url(url, base)
      if (parsed === undefined) {
        return Effect.flatMap(Diagnostics.CurrentPreset, (preset) => {
          const id = Operation.idNow()
          const make = (p: Diagnostics.Preset) => pageError("Page.goto", invalidGotoUrl(url, base, p), id)
          return Effect.fail(Redaction.withErrorMessage(make(preset), (p) => make(p).message, preset))
        })
      }
      const validated = NavigationOptions.gotoOptions(options)
      if (validated instanceof Reason.InvalidInput) {
        return Effect.fail(pageError("Page.goto", validated, Operation.idNow()))
      }
      if ("_tag" in validated) {
        const referer = validated.referer
        return Effect.flatMap(Diagnostics.CurrentPreset, (preset) => {
          const id = Operation.idNow()
          const make = (p: Diagnostics.Preset) => pageError("Page.goto", invalidReferer(referer, p), id)
          return Effect.fail(Redaction.withErrorMessage(make(preset), (p) => make(p).message, preset))
        })
      }
      const { accept, navigation, waitUntil } = validated
      return navigateIn(
        self,
        "Page.goto",
        Option.some(Urls.reported(parsed.href)),
        (id, outcomeScope) =>
          Effect.map(adapter.navigate(entry.id, parsed.href, { ...navigation, outcomeScope }), Option.some).pipe(
            Effect.mapError((error) =>
              !Deadline.isTimeout(error) && error.reason._tag === "InvalidInput"
                ? pageError("Page.goto", error.reason, id)
                : failure("Page.goto", id, error)
            )
          ),
        waitUntil,
        accept
      ).pipe(Effect.map(Option.getOrThrow))
    },
    setContent: (html, options) => {
      const waitUntil = NavigationOptions.readinessOptions(options, "load")
      if (waitUntil instanceof Reason.InvalidInput) {
        return Effect.fail(pageError("Page.setContent", waitUntil, Operation.idNow()))
      }
      return Effect.gen(function*() {
        const record = yield* Operation.record
        const key = `__strider_setContent_${record.id}`
        // Where the protocol reports the write's `document.open()`, the replacement's readiness is the model's,
        // which needs no script in the page; where it doesn't, it is a listener's, registered and awaited from
        // Strider's own world, whose listeners the browser calls even when the page's scripts are off (Firefox's
        // per-tab switch calls none registered from the page's). A backend without worlds uses the page's
        const write = adapter.reportsDocumentOpen
          ? Effect.gen(function*() {
            const realm = yield* Evaluation.pageRealm(runtime, entry, { _tag: "Main" }, record.id, record.budget.at)
            const args = yield* Evaluation.toLocal([html], realm)
            // Read at the write, under the input permit: the model's document and its generation, which the
            // browser's report of the write's `document.open()` increments, after every report of the old document
            // and before every report of its replacement
            const written = yield* record.bound(entry.input.withPermit(Effect.gen(function*() {
              const status = (yield* entry.state.get).status
              const current = status._tag === "Open" ? model.document(status.document.id) : Option.none()
              const before = Option.isSome(current) ? Option.some(yield* current.value.state.get) : Option.none()
              yield* Evaluation.call(runtime, {
                dispatch: record,
                realm,
                functionDeclaration: ((html: string) => {
                  document.open()
                  document.write(html)
                  document.close()
                }).toString(),
                arguments: args,
                result: "value",
                userActivation: false,
                page: Option.some(entry),
                at: record.budget.at,
                id: record.id
              })
              return { current, before }
            })))
            const { before, current } = written
            if (waitUntil === "commit" || Option.isNone(current) || Option.isNone(before)) return
            // The replacement's readiness, from the browser's reports rather than a listener in the page, which
            // doesn't run with scripting disabled: a newer generation's, so none of the old document's counts
            const generation = before.value.generation
            const ready = (state: Model.DocumentState) =>
              state.generation > generation &&
              ((waitUntil === "load" && state.readiness === "complete") ||
                (waitUntil === "domContentLoaded" &&
                  (state.readiness === "interactive" || state.readiness === "complete")))
            // A document that ends first, as by a navigation, has nothing left to wait for
            const reached = yield* current.value.state.changes.pipe(
              Stream.filter(ready),
              Stream.runHead,
              Effect.raceFirst(Deferred.await(current.value.ended)),
              BrowserClock.until(record.budget.at)
            )
            if (Option.isNone(reached)) return yield* Effect.fail({ _tag: "Deadline" as const })
          })
          : Effect.gen(function*() {
            const world = yield* Runtime.ownWorld(runtime, Runtime.utilityWorld)
            const realm = yield* Evaluation.pageRealm(runtime, entry, world, record.id, record.budget.at)
            const call = (
              fn: Function,
              args: ReadonlyArray<Adapter.LocalValue>,
              write: boolean,
              at = record.budget.at
            ) =>
              Evaluation.call(runtime, {
                ...(write ? { dispatch: record } : {}),
                realm,
                functionDeclaration: fn.toString(),
                arguments: args,
                result: "value",
                userActivation: false,
                page: Option.some(entry),
                at,
                id: record.id
              })
            const args = yield* Evaluation.toLocal([html, waitUntil, key], realm)
            const keyed = yield* Evaluation.toLocal([key], realm)
            const waitForEvent = waitUntil === "load" || waitUntil === "domContentLoaded"
            return yield* record.bound(
              Effect.gen(function*() {
                yield* entry.input.withPermit(call(
                  (html: string, waitUntil: string, key: string) => {
                    document.open()
                    if (waitUntil === "load" || waitUntil === "domContentLoaded") {
                      const target = waitUntil === "load" ? window : document
                      const event = waitUntil === "load" ? "load" : "DOMContentLoaded"
                      let finish!: () => void
                      const ready = new Promise<void>((resolve) => {
                        finish = () => {
                          target.removeEventListener(event, finish)
                          resolve()
                        }
                        target.addEventListener(event, finish, { once: true })
                      })
                      Reflect.set(globalThis, key, { ready, finish })
                    }
                    document.write(html)
                    document.close()
                  },
                  args,
                  true
                ))
                if (waitForEvent) {
                  // Await in the same realm: a later navigation cannot satisfy this replacement's readiness.
                  yield* call((key: string) => Reflect.get(globalThis, key).ready, keyed, false)
                }
              }).pipe(Effect.ensuring(
                !waitForEvent ? Effect.void : Operation.detached(Effect.gen(function*() {
                  const at = yield* BrowserClock.after(1000)
                  const cleaned = yield* call(
                    (key: string) => {
                      const pending = Reflect.get(globalThis, key)
                      if (pending !== undefined) {
                        pending.finish()
                        Reflect.deleteProperty(globalThis, key)
                      }
                    },
                    keyed,
                    false,
                    at
                  ).pipe(Effect.exit)
                  record.noteCleanup(
                    Exit.isSuccess(cleaned) ||
                      Option.exists(Exit.findErrorOption(cleaned), (error) => error._tag === "Gone")
                      ? { _tag: "Completed" }
                      : { _tag: "Failed", cause: Exit.isFailure(cleaned) ? Cause.pretty(cleaned.cause) : "" }
                  )
                }))
              ))
            )
          })
        return yield* write.pipe(
          Effect.mapError((failure) =>
            failure._tag === "Timeout" ? failure : failure._tag === "Gone" ? failure.error : failure._tag === "Deadline"
              ? record.timeout(
                Option.some(
                  record.dispatch._tag === "MayHaveBeenSent"
                    ? "The document did not finish replacement and readiness before the deadline; scripts and requests may still be running"
                    : failure.hint ??
                      "The document did not finish replacement and readiness before the deadline; scripts and requests may still be running"
                )
              )
              : pageError("Page.setContent", failure.reason, record.id)
          )
        )
      }).pipe(
        Effect.raceFirst(Runtime.pageEnded(entry)),
        Operation.named("Page.setContent", {
          attributes: { "browser.page.id": entry.id, "browser.document.wait_until": waitUntil }
        })
      )
    },
    reload: (options) =>
      withWaitUntil("Page.reload", options, "commit", (waitUntil) =>
        navigateIn(
          self,
          "Page.reload",
          Option.none(),
          (id, outcomeScope) =>
            adapter.reload(entry.id, { ignoreCache: options?.bypassCache ?? false, outcomeScope }).pipe(
              Effect.map(Option.some),
              Effect.mapError((error) => failure("Page.reload", id, error))
            ),
          waitUntil,
          [],
          true
        ).pipe(Effect.map(Option.getOrThrow))),
    back: (options) =>
      withWaitUntil("Page.back", options, "commit", (waitUntil) =>
        navigateIn(
          self,
          "Page.back",
          Option.none(),
          (id, outcomeScope) =>
            adapter.traverse(entry.id, -1, { outcomeScope }).pipe(
              Effect.mapError((error) => failure("Page.back", id, error))
            ),
          waitUntil
        )),
    forward: (options) =>
      withWaitUntil("Page.forward", options, "commit", (waitUntil) =>
        navigateIn(
          self,
          "Page.forward",
          Option.none(),
          (id, outcomeScope) =>
            adapter.traverse(entry.id, 1, { outcomeScope }).pipe(
              Effect.mapError((error) => failure("Page.forward", id, error))
            ),
          waitUntil
        )),
    evaluateInMainWorld: <Args extends ReadonlyArray<unknown>, A>(
      fn: (...args: Args) => A | Promise<A>,
      ...args: Args
    ) =>
      evaluateIn(
        self,
        "Page.evaluateInMainWorld",
        { _tag: "Main" },
        fn,
        args,
        "value",
        (_realm, value) => Evaluation.fromRemote(value)
      ) as Effect.Effect<
        JSHandle.Serialized<A>,
        Page.PageError | Target.TargetGone | Deadline.Timeout
      >,
    evaluateHandle: <Args extends ReadonlyArray<unknown>, A>(fn: (...args: Args) => A | Promise<A>, ...args: Args) =>
      evaluateIn(
        self,
        "Page.evaluateHandle",
        Evaluation.isolatedWorld,
        fn,
        args,
        "handle",
        (realm, value) => Evaluation.own<Awaited<A>>(runtime, realm, value, Option.some(entry))
      ),
    evaluateHandleInMainWorld: <Args extends ReadonlyArray<unknown>, A>(
      fn: (...args: Args) => A | Promise<A>,
      ...args: Args
    ) =>
      evaluateIn(
        self,
        "Page.evaluateHandleInMainWorld",
        { _tag: "Main" },
        fn,
        args,
        "handle",
        (realm, value) => Evaluation.own<Awaited<A>>(runtime, realm, value, Option.some(entry))
      ),
    keyboard: Devices.keyboard({ runtime, page: entry }),
    mouse: Devices.mouse({ runtime, page: entry }),
    clock: Clock.make({
      runtime,
      scope: declared,
      context: entry.contextEntry,
      pages: () => [entry],
      name: "Page.clock",
      // One timeline covers a page
      conflicting: () =>
        Clock.isInstalled(runtime.timelines, entry.contextEntry) ? Option.some("UserContext.clock") : Option.none()
    }, entry),
    route: (<E, R, P extends Route.Phase = "request">(
      pattern: Url.Filter,
      handler: Route.Handler<E, R, P>,
      options?: Route.Options<P>
    ) =>
      Routes.register(
        {
          runtime,
          scope: declared,
          routes: entry,
          context: owner.context,
          target: { _tag: "Page", id: entry.id },
          operation: "Page.route"
        },
        pattern,
        handler,
        (options?.phase ?? "request") as P,
        options?.times
      )) as Page.Page["route"],
    routeWebSocket: (pattern, handler, options) =>
      WebSocketRoutes.register(runtime, entry.contextEntry, entry, handler, pattern, options),
    observeWebSockets: (options) => WebSocketObservations.register(runtime, entry.contextEntry, entry, options),
    addLocatorHandler: (locator, handler, options) => LocatorHandlers.add(locatorOwner, locator, handler, options),
    exposeBinding: (name, schemas, handler) =>
      Bindings.expose(runtime, entry.contextEntry, entry, name, schemas, handler),
    addInitScript: (script, options) =>
      InitScripts.add({ runtime, scope: declared, operation: "Page.addInitScript" }, entry.context, script, options),
    addScriptTag: Effect.fnUntraced(
      function*(script: ScriptTag.Source, options?: ScriptTag.Options | undefined) {
        const record = yield* Operation.record
        return yield* Effect.gen(function*() {
          const spec = yield* Effect.mapError(
            Tags.script(runtime, script, options),
            (reason): Tags.Failure => ({ _tag: "Reason", reason })
          )
          const realm = yield* Evaluation.pageRealm(runtime, entry, { _tag: "Main" }, record.id, record.budget.at)
          return yield* Tags.insert<HTMLScriptElement>(runtime, realm, entry, spec, record)
        }).pipe(
          Effect.mapError(Tags.fail(record, (reason) => pageError("Page.addScriptTag", reason, record.id)))
        )
      },
      Operation.named("Page.addScriptTag", { attributes: { "browser.page.id": entry.id } })
    ),
    addStyleTag: Effect.fnUntraced(
      function*(style: StyleTag.Source) {
        const record = yield* Operation.record
        return yield* Effect.gen(function*() {
          const spec = yield* Effect.mapError(Tags.style(runtime, style), (reason): Tags.Failure => ({
            _tag: "Reason",
            reason
          }))
          const realm = yield* Evaluation.pageRealm(runtime, entry, { _tag: "Main" }, record.id, record.budget.at)
          return yield* Tags.insert<HTMLStyleElement | HTMLLinkElement>(runtime, realm, entry, spec, record)
        }).pipe(
          Effect.mapError(Tags.fail(record, (reason) => pageError("Page.addStyleTag", reason, record.id)))
        )
      },
      Operation.named("Page.addStyleTag", { attributes: { "browser.page.id": entry.id } })
    ),
    emulate: (settings) => Emulation.emulate({ runtime, scope: declared, operation: "Page.emulate" }, settings),
    activate: Effect.gen(function*() {
      const { id } = yield* Operation.record
      yield* adapter.activatePage(entry.id).pipe(
        Effect.catch((error): Effect.Effect<never, Page.PageError | Target.TargetGone | Deadline.Timeout> => {
          const mapped = Operation.fromAdapter(error, id, runtime.backend)
          // A backend that can't bring a page forward says so, as attached stock WebKit does
          return mapped._tag === "Reason"
            ? Effect.fail(pageError("Page.activate", mapped.reason, id))
            : Effect.fail(mapped.error)
        })
      )
    }).pipe(Operation.named("Page.activate", { attributes: { "browser.page.id": entry.id } })),
    collectGarbage: Effect.gen(function*() {
      const { id } = yield* Operation.record
      yield* adapter.collectGarbage(entry.id).pipe(
        Effect.catch((error): Effect.Effect<never, Page.PageError | Target.TargetGone | Deadline.Timeout> => {
          const mapped = Operation.fromAdapter(error, id, runtime.backend)
          // A Firefox started without the pref that gives its windows `TestUtils` can't collect
          return mapped._tag === "Reason"
            ? Effect.fail(pageError("Page.collectGarbage", mapped.reason, id))
            : Effect.fail(mapped.error)
        })
      )
    }).pipe(Operation.named("Page.collectGarbage", { attributes: { "browser.page.id": entry.id } })),
    close: ((options?: { readonly runBeforeUnload?: boolean | undefined; readonly reason?: string | undefined }) => {
      const runBeforeUnload = options?.runBeforeUnload === true
      const reason = options?.reason
      return Effect.gen(function*() {
        const record = yield* Operation.record
        const id = record.id
        if (Option.isSome(yield* Deferred.poll(entry.closed))) return
        // A correlated refusal names this close. Backends without correlation count the page's stays.
        const stays = (yield* entry.state.get).stayed
        const refusal = runBeforeUnload ? yield* Deferred.make<void>() : undefined
        const stayed = refusal !== undefined
          ? Effect.raceFirst(
            Deferred.await(refusal),
            entry.state.changes.pipe(Stream.filter((state) => state.stayed > stays), Stream.runHead)
          )
          : Effect.never
        record.markSent()
        // Sent apart, in the model's scope: the close runs to its own end, whenever this stops waiting
        const close = yield* model.closeApart(entry.id, { runBeforeUnload, reason, refusal })
        // Its failure, unless the page was gone already, which its end reports; its reply is no outcome
        const refused = Effect.flatMap(
          Fiber.await(close),
          (exit): Effect.Effect<never, Page.PageError | Deadline.Timeout> => {
            // Interrupted, it went with the model's scope, and the connection's loss ends the page
            const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none()
            if (Option.isNone(error)) return Effect.never
            const mapped = Operation.fromAdapter(error.value, id, runtime.backend)
            // A backend that can't ask the page refuses to, naming the capability (`close.runBeforeUnload`)
            return mapped._tag === "Gone"
              ? Effect.never
              : mapped._tag === "Timeout"
              ? Effect.fail(mapped.error)
              : Effect.fail(pageError("Page.close", mapped.reason, id))
          }
        )
        // Done once the page ends, whether or not the browser has answered the close
        const outcome = yield* record.bound(
          Deferred.await(entry.closed).pipe(
            Effect.as("closed" as const),
            Effect.raceFirst(Effect.as(stayed, "stayed" as const)),
            Effect.raceFirst(refused)
          ),
          // Without the prompt, the close returns at the browser's answer, so its fiber says whether it came
          () =>
            Option.some(
              runBeforeUnload
                ? "The browser was asked to close the page, and hadn't confirmed it by the deadline; a " +
                  "beforeunload prompt nothing decided keeps it open"
                : close.pollUnsafe() === undefined
                ? "The browser was asked to close the page, and hadn't confirmed it by the deadline"
                : "The browser answered the command to close the page, and the page hadn't ended by the deadline"
            )
        )
        if (outcome === "stayed") {
          return yield* Effect.fail(pageError(
            "Page.close",
            new Page.CloseCanceled({ hint: "The page's beforeunload prompt was answered with stay" }),
            id
          ))
        }
      }).pipe(Operation.named("Page.close", {
        attributes: { "browser.page.id": entry.id, "browser.close.run_before_unload": runBeforeUnload }
      }))
    }) as Page.Page["close"]
  }
  // A handle made under a grant fails above observe once the grant is released, and its declarations go with it
  const handle = Option.isSome(owner.grant)
    ? Access.guard(page, owner.grant.value, Guarded.page)
    : page
  Handles.registerPage(handle, { runtime, entry, grant: owner.grant })
  return handle
}
