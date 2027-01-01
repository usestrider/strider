/**
 * Releasing from a page that is closing. Chromium holds the reply to a command the page's renderer answers while a
 * navigation is under way in it, a dialog is open on it, or its script never yields, and the page's close, which would
 * end all three, comes after the releases.
 */
import * as Effect from "effect/Effect"
import type { State, TargetEntry } from "./state.ts"

/** Whether a dialog is open on the target: Chromium answers no command the target's renderer answers until it closes. */
export const dialogOpen = (state: State, target: TargetEntry) =>
  [...state.obligations.values()].some((obligation) => obligation._tag === "Prompt" && obligation.target === target)

/** Whether a cross-document navigation is under way in a frame the target owns, or about to be. */
export const navigationPending = (state: State, target: TargetEntry) =>
  [...state.frames.values()].some((frame) =>
    frame.owner === target &&
    (frame.expected.list.length > 0 || frame.pendingNavigates.size > 0 || frame.expectedLoaders.size > 0 ||
      [...frame.navigations.values()].some((navigation) => !navigation.sameDocument))
  )

/**
 * Sends a release's commands to a target and waits for their replies. On a page that is closing, only until a
 * navigation is pending in the target, a dialog is open on it, or the page stops answering. The commands run on in the
 * connection's scope. A page that stays open is waited for one command timeout.
 */
export const releaseOn = <E, R>(state: State, target: TargetEntry, release: Effect.Effect<void, E, R>) =>
  Effect.suspend(() => {
    if (target.page === undefined || state.closingWait === undefined) return release
    return Effect.asVoid(state.closingWait(
      [target.page.id],
      release,
      state.buffer.waitFor(() => navigationPending(state, target) || dialogOpen(state, target) || undefined)
    ))
  })
