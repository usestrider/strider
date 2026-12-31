/**
 * What a navigation's event needs and `Page` doesn't: a navigation that got somewhere as a
 * `PageNavigation`, and the wait for the readiness `waitUntil` asks of the document it committed. `PageNavigation`
 * imports it, so it imports no `Page`.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import type * as Deadline from "../Deadline.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import type * as Target from "../Target.ts"
import type * as Url from "../Url.ts"
import * as BrowserClock from "./browserClock.ts"
import type * as Model from "./model.ts"
import * as Restoration from "./restoration.ts"

/**
 * The latest cross-document navigation currently under way in `frame` or any of its ancestors up to `page` (always
 * including `page`), or `undefined` when none is pending. A child frame's navigation does not block its parent or
 * sibling frames; an ancestor's or the main frame's blocks every descendant frame.
 */
export const pendingNavigation = (
  state: Model.PageState,
  page: Target.NavigableId,
  frame: Target.NavigableId
): Model.PendingNavigation | undefined => {
  if (state.navigating.length === 0) return undefined
  if (frame === page) return state.navigating.findLast((each) => each.frame === page)
  const chain = new Set<Target.NavigableId>([page, frame])
  let current = frame
  while (current !== page) {
    const entry = state.frames.find((each) => each.id === current)
    if (entry === undefined || chain.has(entry.parent)) break
    chain.add(entry.parent)
    current = entry.parent
  }
  return state.navigating.findLast((each) => chain.has(each.frame))
}

/**
 * The pending cross-document navigation holding `frame` when `frame` is a child frame and the page's main frame is
 * not itself navigating (so unrelated frames on the page can still accept input), or `undefined` otherwise.
 */
export const childPendingNavigation = (
  state: Model.PageState,
  page: Target.NavigableId,
  frame: Target.NavigableId
): Model.PendingNavigation | undefined =>
  frame === page || pendingNavigation(state, page, page) !== undefined
    ? undefined
    : pendingNavigation(state, page, frame)

/** Whether a navigation got somewhere: to a document, or to a new place in its own. */
export const gotSomewhere = (outcome: Model.NavigationOutcome): boolean =>
  outcome._tag === "Committed" || outcome._tag === "SameDocument" || outcome._tag === "Restored" ||
  outcome._tag === "Activated"

/** A navigation that got somewhere, at `at` (where it ended); `None` for one that didn't. */
export const succeeded = (
  model: Model.Model,
  navigation: PageNavigation.Id,
  page: Target.NavigableId,
  frame: Target.NavigableId,
  at: Url.Url,
  outcome: Model.NavigationOutcome
): Option.Option<PageNavigation.PageNavigation> => {
  switch (outcome._tag) {
    case "Committed":
      return Option.some({
        _tag: "Committed",
        id: navigation,
        page,
        frame,
        url: at,
        document: outcome.document,
        response: Option.flatMap(outcome.response, model.response)
      })
    case "SameDocument":
      return Option.some({
        _tag: "SameDocument",
        id: navigation,
        page,
        frame,
        url: at,
        document: outcome.document,
        via: outcome.via
      })
    case "Restored":
      return Option.some({ _tag: "Restored", id: navigation, page, frame, url: at, document: outcome.document })
    case "Activated":
      return Option.some({ _tag: "Activated", id: navigation, page, frame, url: at, document: outcome.document })
    default:
      return Option.none()
  }
}

/** How the wait for a committed document's readiness ended. */
export type Reached =
  /** It reached the readiness asked for, or the navigation needs no wait. */
  | { readonly _tag: "Reached" }
  /** Its document ended first, for `reason`; none when the model no longer knows the document. */
  | { readonly _tag: "Ended"; readonly reason: Option.Option<Target.CloseReason> }
  /** The deadline came first. */
  | { readonly _tag: "Deadline" }

const reachedNow: Reached = { _tag: "Reached" }

/**
 * Waits for a committed document to reach `waitUntil`, or to end first, which says why; the deadline, when one is
 * given, bounds it. A restored document, which is loaded, is waited on for its frames and workers, and to be brought up
 * to date with what changed while it was cached (`restoration.ts`), whatever `waitUntil` is; a dialog opening ends the
 * latter wait. Any other navigation needs no wait.
 */
export const reached = (
  model: Model.Model,
  result: PageNavigation.PageNavigation,
  waitUntil: PageNavigation.LoadState,
  deadline: Option.Option<MonotonicInstant.MonotonicInstant>
): Effect.Effect<Reached, Deadline.Timeout> => {
  const within = <E>(wait: Effect.Effect<Reached, E>) =>
    Option.match(deadline, {
      onNone: () => wait,
      onSome: (at) =>
        wait.pipe(BrowserClock.until(at), Effect.map(Option.getOrElse((): Reached => ({ _tag: "Deadline" }))))
    })
  // A restored document is loaded; what it waits for, whatever `waitUntil` is, are its frames and workers, and to be
  // brought up to date with what changed while it was cached
  if (result._tag === "Restored") {
    const running = Option.flatMap(model.document(result.document), Restoration.finished)
    const page = model.page(result.page)
    // A dialog blocks the page's script until it is answered, which may be the caller's to do once this returns
    const dialog = Option.isNone(page) ? Effect.never : page.value.state.changes.pipe(
      Stream.filter((state) => Option.isSome(state.dialog)),
      Stream.runHead
    )
    const restoredWait = Option.match(running, {
      onNone: () =>
        model.adapter.restored(result.document).pipe(
          Effect.catchTag("AdapterError", () => Effect.void),
          Effect.as(reachedNow)
        ),
      onSome: (done) => within(done.pipe(Effect.raceFirst(dialog), Effect.as(reachedNow)))
    })
    return restoredWait
  }
  if (waitUntil === "commit" || result._tag !== "Committed") return Effect.succeed(reachedNow)
  const found = model.document(result.document)
  if (Option.isNone(found)) return Effect.succeed<Reached>({ _tag: "Ended", reason: Option.none() })
  const document = found.value
  const ready = (readiness: string) =>
    (waitUntil === "load" && readiness === "complete") ||
    (waitUntil === "domContentLoaded" && (readiness === "interactive" || readiness === "complete"))
  const wait = document.state.changes.pipe(
    Stream.filter((state) => ready(state.readiness)),
    Stream.runHead,
    Effect.as(reachedNow),
    Effect.raceFirst(
      Effect.map(Deferred.await(document.ended), (reason): Reached => ({ _tag: "Ended", reason: Option.some(reason) }))
    )
  )
  return within(wait)
}

const attached = (page: Model.PageEntry, frame: Target.NavigableId) =>
  Effect.map(page.state.get, (state) => state.frames.some((each) => each.id === frame))

/**
 * Whether a frame's navigation that didn't get anywhere ended with the frame's removal. A browser can report the
 * navigation's failure, its load canceled, just before the frame's removal, so one round trip first brings in what
 * the browser sent before it. A removal can't answer with a 204 or 205, start a download, or leave a command with
 * nothing to do, so those ask nothing: the round trip can wait for a busy parent frame. A page's own navigation, and
 * one that got somewhere, didn't.
 */
export const left = Effect.fnUntraced(function*(
  model: Model.Model,
  page: Model.PageEntry,
  frame: Target.NavigableId,
  outcome: Model.NavigationOutcome
) {
  if (outcome._tag === "FrameRemoved") return true
  if (frame === page.id || gotSomewhere(outcome)) return false
  if (!(yield* attached(page, frame))) return true
  if (outcome._tag !== "Failed" && outcome._tag !== "Superseded" && outcome._tag !== "Canceled") return false
  yield* model.adapter.settled(frame, Option.none())
  return !(yield* attached(page, frame))
})

/**
 * Whether a frame's committed document ended with the frame's removal, before or after it reached the readiness
 * asked for: a document that ends otherwise, as when another navigation replaces it, counts as reached.
 */
export const detached = Effect.fnUntraced(function*(
  model: Model.Model,
  page: Model.PageEntry,
  result: PageNavigation.PageNavigation,
  reached: Reached
) {
  if (result.frame === page.id || result._tag !== "Committed") return false
  if (reached._tag === "Ended" && Option.isSome(reached.reason)) return reached.reason.value._tag === "FrameDetached"
  const committed = model.document(result.document)
  const why = Option.isSome(committed) ? yield* Deferred.poll(committed.value.ended) : Option.none()
  return Option.isSome(why) ? (yield* why.value)._tag === "FrameDetached" : !(yield* attached(page, result.frame))
})
