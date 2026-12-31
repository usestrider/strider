/**
 * Frame handles: one frame of a page, by its navigable id. Everything a handle reads, the page's frame entries and
 * each document's state, is the model's already, so a page whose frames no one holds does no more work.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Deadline from "../Deadline.ts"
import * as Diagnostics from "../Diagnostics.ts"
import * as Frame from "../Frame.ts"
import type * as JSHandle from "../JSHandle.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import * as Page from "../Page.ts"
import * as Reason from "../Reason.ts"
import * as Target from "../Target.ts"
import type * as Url from "../Url.ts"
import * as Access from "./access.ts"
import type * as Adapter from "./adapter.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Evaluation from "./evaluation.ts"
import type * as Model from "./model.ts"
import * as NavigationOptions from "./navigationOptions.ts"
import * as Operation from "./operation.ts"
import * as PageImpl from "./page.ts"
import type { Readable } from "./readable.ts"
import * as Redaction from "./redaction.ts"
import * as Runtime from "./runtime.ts"
import * as SetupWait from "./setupWait.ts"
import * as Urls from "./urls.ts"
import * as Watchable from "./watchable.ts"

/** What a frame handle is made from: the page's runtime and entry, its grant, and the frame's id. */
export interface Owner {
  readonly runtime: Runtime.Runtime
  readonly page: Model.PageEntry
  readonly grant: Option.Option<Access.Grant>
  readonly id: Target.NavigableId
}

/**
 * The frame as the model has it now: its URL and current document, or `None` once it has left its page. A page's top
 * frame is attached from the start, without a document until its first one commits.
 */
interface View {
  readonly page: Model.PageState
  readonly frame: Option.Option<
    {
      readonly url: Url.Url
      readonly document: Option.Option<Target.DocumentId>
      readonly running?: boolean | undefined
    }
  >
  readonly document: Option.Option<Model.DocumentState>
}

const frameIn = (owner: Owner, state: Model.PageState): View["frame"] => {
  if (owner.id === owner.page.id) {
    switch (state.status._tag) {
      case "Opening":
        return Option.some({ url: state.status.url, document: Option.none() })
      case "Open":
        return Option.some({ url: state.status.url, document: Option.some(state.status.document.id) })
      default:
        return Option.none()
    }
  }
  const entry = state.frames.find((frame) => frame.id === owner.id)
  return entry === undefined
    ? Option.none()
    : Option.some({ url: entry.url, document: entry.document, running: entry.running })
}

/** Whether the frame was attached while already running and hasn't answered since. */
const unanswered = (view: View) => Option.exists(view.frame, (each) => each.running === true)

/** The page's state and the frame's current document's, together: a read of state the model already keeps. */
const view = (owner: Owner): Readable<View> => {
  const model = owner.runtime.model
  const documentOf = (frame: View["frame"]) =>
    Option.flatMap(frame, (each) => Option.flatMap(each.document, model.document))
  const make = (page: Model.PageState, document: Option.Option<Model.DocumentState>): View => ({
    page,
    frame: frameIn(owner, page),
    document
  })
  const getUnsafe = () => {
    const page = owner.page.state.getUnsafe()
    return make(page, Option.map(documentOf(frameIn(owner, page)), (entry) => entry.state.getUnsafe()))
  }
  return {
    get: Effect.sync(getUnsafe),
    getUnsafe,
    changes: owner.page.state.changes.pipe(
      Stream.switchMap((page) => {
        const document = documentOf(frameIn(owner, page))
        return Option.isNone(document)
          ? Stream.make(make(page, Option.none()))
          : Stream.map(document.value.state.changes, (state) => make(page, Option.some(state)))
      })
    )
  }
}

const project = (state: View): Option.Option<Frame.Status> => {
  if (Option.isNone(state.frame)) return Option.some({ _tag: "Detached" })
  const frame = state.frame.value
  const document = Option.flatMap(
    frame.document,
    (id) =>
      Option.map(state.document, (document): Page.DocumentStatus => ({
        id,
        readiness: document.readiness,
        lifecycle: "active"
      }))
  )
  return Option.some({
    _tag: "Attached",
    url: Option.match(state.document, { onNone: () => frame.url, onSome: (document) => document.url }),
    document
  })
}

const pageEnded = ({ page }: View): Option.Option<Target.CloseReason> =>
  page.status._tag === "Closed" ? Option.some(page.status.reason) : Option.none()

const pageError = (operation: string, reason: Page.PageErrorReason, id: Diagnostics.OperationId) =>
  new Page.PageError({ operation, reason, diagnostics: Operation.diagnostics(id) })

const frameError = (operation: string, reason: Frame.FrameErrorReason, id: Diagnostics.OperationId) =>
  Redaction.withReasonMessage(new Frame.FrameError({ operation, reason, diagnostics: Operation.diagnostics(id) }))

/** A handle on one frame of a page, at the access the page was reached with. */
export const make = (owner: Owner): Frame.Frame => {
  const { runtime, page: entry, id: frame } = owner
  const model = runtime.model
  const state = view(owner)
  const target: Target.Description = { _tag: "Frame", id: frame }

  /** Waits while the frame's setup is pending; a `Timeout` of a deadline that ends the wait says so. */
  const answered = Effect.suspend(() =>
    unanswered(state.getUnsafe())
      ? SetupWait.awaitingAttached(
        state.changes.pipe(
          Stream.filter((each) => !unanswered(each) || Option.isSome(pageEnded(each))),
          Stream.runHead,
          Effect.asVoid
        )
      )
      : Effect.void
  )

  /** The frame leaving its page, or the page closing: either fails what runs against it. */
  const ended = Effect.flatMap(
    state.changes.pipe(
      Stream.filter((each) => Option.isNone(each.frame) || Option.isSome(pageEnded(each))),
      Stream.runHead
    ),
    (each) =>
      Effect.flatMap(Operation.currentDiagnostics, (diagnostics) =>
        Effect.fail(
          new Target.TargetGone({
            target,
            reason: Option.getOrElse(
              Option.flatMap(each, pageEnded),
              (): Target.CloseReason => new Target.FrameDetached({})
            ),
            diagnostics
          })
        ))
  )

  /** The realm of a world in the frame's current document, following the frame to its next one if it ends. */
  const realm = (
    world: Adapter.World,
    id: Diagnostics.OperationId,
    at: MonotonicInstant.MonotonicInstant
  ): Effect.Effect<PageImpl.Realm, Evaluation.Failure> =>
    Effect.gen(function*() {
      const follow = Runtime.followDocuments(runtime, entry, at)
      while (true) {
        yield* Runtime.awaitNavigations(entry, frame, id, at).pipe(
          Effect.mapError((failure): Evaluation.Failure =>
            failure._tag === "Gone"
              ? {
                _tag: "Gone",
                error: new Target.TargetGone({
                  target,
                  reason: failure.error.reason,
                  diagnostics: failure.error.diagnostics
                })
              }
              : Evaluation.fromSend(failure)
          )
        )
        if ((yield* BrowserClock.left(at)) <= 0) return yield* Effect.fail<Evaluation.Failure>({ _tag: "Deadline" })
        type DocumentWait = { readonly _tag: "View"; readonly view: View } | { readonly _tag: "Navigating" }
        const documented = Effect.raceFirst(
          state.changes.pipe(
            Stream.filter((each) =>
              Option.isNone(each.frame) || Option.isSome(pageEnded(each)) ||
              Option.isSome(Option.flatMap(each.frame, (frame) => frame.document))
            ),
            Stream.runHead,
            Effect.map(Option.map((view): DocumentWait => ({ _tag: "View", view })))
          ),
          Effect.as(Runtime.navigationPending(entry, frame), Option.some<DocumentWait>({ _tag: "Navigating" }))
        )
        const waited = yield* answered.pipe(
          Effect.andThen(documented),
          BrowserClock.until(at),
          Effect.map(Option.flatten)
        )
        if (Option.isNone(waited)) return yield* Effect.fail<Evaluation.Failure>({ _tag: "Deadline" })
        if (waited.value._tag === "Navigating") continue
        const document = Option.flatMap(waited.value.view.frame, (each) => each.document)
        if (Option.isNone(document) || Option.isSome(pageEnded(waited.value.view))) {
          return yield* Effect.flip(ended).pipe(
            Effect.flatMap((error) => Effect.fail<Evaluation.Failure>({ _tag: "Gone", error }))
          )
        }
        const again = follow()
        const answer = runtime.model.adapter.realm(document.value, world).pipe(
          Effect.map((realm) => ({ _tag: "Realm" as const, realm })),
          Effect.catch((error) =>
            !Deadline.isTimeout(error) && error.reason._tag === "Gone"
              ? Effect.succeed(new Runtime.Again(Runtime.reportedGone(document.value, error)))
              : Effect.fail(Evaluation.unanswered(Evaluation.fromAdapter(error, id, runtime.backend), entry, "frame"))
          )
        )
        const found = yield* Effect.raceFirst(
          Evaluation.unlessPromptBlocked(Option.some(entry), answer),
          Effect.as(Runtime.navigationPending(entry, frame), new Runtime.Again())
        )
        if (found._tag === "Realm") return { realm: found.realm, document }
        yield* again(found.gone).pipe(Effect.mapError(Evaluation.fromSend))
      }
    })

  /**
   * An evaluation whose realm went away: the frame's removal when the frame has left the page or the call's document
   * ended with it, and the realm's own end otherwise, as when a navigation replaced the document. A browser can
   * report the realm's end just before the frame's removal, so one round trip first brings in what the browser sent
   * before it; whatever the model says then decides, at once.
   */
  const gone = Effect.fnUntraced(
    function*(error: Target.TargetGone, document: Option.Option<Target.DocumentId>) {
      if (error.target._tag !== "Realm") return error
      const detached = new Target.TargetGone({
        target,
        reason: new Target.FrameDetached({}),
        diagnostics: error.diagnostics
      })
      if (Option.isNone((yield* state.get).frame)) return detached
      yield* model.adapter.settled(frame, document)
      if (Option.isNone((yield* state.get).frame)) return detached
      const entry = Option.flatMap(document, model.document)
      const why = Option.isSome(entry) ? yield* Deferred.poll(entry.value.ended) : Option.none()
      return Option.isSome(why) && (yield* why.value)._tag === "FrameDetached" ? detached : error
    }
  )

  const driven: PageImpl.Driven<Frame.FrameError> = {
    runtime,
    entry,
    navigable: frame,
    ended,
    error: frameError,
    attributes: { "browser.page.id": entry.id, "browser.frame.id": frame },
    realm,
    noun: "frame",
    check: Access.check(owner.grant),
    gone,
    // A navigation waits for the frame, as a page's waits for its page
    answered
  }

  const goto = (url: string, options?: Page.GotoOptions | undefined) => {
    const operation = "Frame.goto"
    const base = BaseUrl.of(entry)
    const parsed = BaseUrl.url(url, base)
    if (parsed === undefined) {
      return Effect.flatMap(Diagnostics.CurrentPreset, (preset) => {
        const id = Operation.idNow()
        const make = (p: Diagnostics.Preset) => frameError(operation, PageImpl.invalidGotoUrl(url, base, p), id)
        return Effect.fail(Redaction.withErrorMessage(make(preset), (p) => make(p).message, preset))
      })
    }
    const validated = NavigationOptions.gotoOptions(options)
    if (validated instanceof Reason.InvalidInput) {
      return Effect.fail(frameError(operation, validated, Operation.idNow()))
    }
    if ("_tag" in validated) {
      const referer = validated.referer
      return Effect.flatMap(Diagnostics.CurrentPreset, (preset) => {
        const id = Operation.idNow()
        const make = (p: Diagnostics.Preset) => frameError(operation, PageImpl.invalidReferer(referer, p), id)
        return Effect.fail(Redaction.withErrorMessage(make(preset), (p) => make(p).message, preset))
      })
    }
    const { accept, navigation, waitUntil } = validated
    const href = parsed.href
    // A child frame's readiness is only waited for where the browser reports it
    const ready = Effect.gen(function*() {
      if (frame !== entry.id && waitUntil !== "commit") {
        const capabilities = yield* SubscriptionRef.get(model.adapter.capabilities)
        const readiness = capabilities.entries.find((each) => each.name === "frames.readiness")
        if (readiness !== undefined && readiness.status !== "supported") {
          return yield* Effect.fail(frameError(
            operation,
            new Reason.Unsupported({
              capability: "frames.readiness",
              backend: runtime.backend,
              hint: `${
                readiness.limitations.join("; ") || `${runtime.backend} doesn't report a frame's readiness`
              }; wait until "commit" instead`
            }),
            Operation.idNow()
          ))
        }
      }
    })
    return PageImpl.navigateIn(
      { ...driven, check: Effect.andThen(driven.check, ready) },
      operation,
      Option.some(Urls.reported(href)),
      (id, outcomeScope) =>
        Effect.map(model.adapter.navigate(frame, href, { ...navigation, outcomeScope }), Option.some).pipe(
          Effect.mapError((error) => {
            if (!Deadline.isTimeout(error) && error.reason._tag === "InvalidInput") {
              return frameError(operation, error.reason, id)
            }
            const mapped = Operation.fromAdapter(error, id, runtime.backend)
            return mapped._tag !== "Reason" ? mapped.error : frameError(operation, mapped.reason, id)
          })
        ),
      waitUntil,
      accept
    ).pipe(Effect.map(Option.getOrThrow))
  }

  return {
    id: frame,
    page: runtime.observed(entry),
    status: Watchable.make({
      ref: state,
      project,
      ended: pageEnded,
      final: (each) => Option.isNone(each.frame),
      target,
      operation: "Frame.status.waitFor"
    }),
    evaluate: <Args extends ReadonlyArray<unknown>, A>(fn: (...args: Args) => A | Promise<A>, ...args: Args) =>
      PageImpl.evaluateIn(
        driven,
        "Frame.evaluate",
        Evaluation.isolatedWorld,
        fn,
        args,
        "value",
        (_realm, value) => Evaluation.fromRemote(value)
      ) as Effect.Effect<JSHandle.Serialized<A>, Frame.FrameError | Target.TargetGone | Deadline.Timeout>,
    evaluateInMainWorld: <Args extends ReadonlyArray<unknown>, A>(
      fn: (...args: Args) => A | Promise<A>,
      ...args: Args
    ) =>
      PageImpl.evaluateIn(
        driven,
        "Frame.evaluateInMainWorld",
        { _tag: "Main" },
        fn,
        args,
        "value",
        (_realm, value) => Evaluation.fromRemote(value)
      ) as Effect.Effect<JSHandle.Serialized<A>, Frame.FrameError | Target.TargetGone | Deadline.Timeout>,
    evaluateHandle: <Args extends ReadonlyArray<unknown>, A>(fn: (...args: Args) => A | Promise<A>, ...args: Args) =>
      PageImpl.evaluateIn(
        driven,
        "Frame.evaluateHandle",
        Evaluation.isolatedWorld,
        fn,
        args,
        "handle",
        (found, value) => Evaluation.own<Awaited<A>>(runtime, found, value, Option.some(entry))
      ),
    goto,
    toString: () => `Frame(${frame})`
  } as Frame.Frame
}

/** `page.frameById(id)`: a handle when the page has a frame with that id now. */
export const byId = (
  owner: Omit<Owner, "id">,
  id: Target.NavigableId
): Effect.Effect<Frame.Frame, Page.PageError> =>
  Effect.gen(function*() {
    const record = yield* Operation.record
    const known = owner.page.id === id ||
      (yield* owner.page.state.get).frames.some((frame) => frame.id === id)
    if (!known) {
      return yield* Effect.fail(pageError(
        "Page.frameById",
        new Reason.InvalidInput({
          input: "id",
          expected: "the id of a frame in page.frames",
          hint: `The page has no frame ${JSON.stringify(id)} now`
        }),
        record.id
      ))
    }
    return make({ ...owner, id })
  }).pipe(Operation.named("Page.frameById", { attributes: { "browser.page.id": owner.page.id } }))
