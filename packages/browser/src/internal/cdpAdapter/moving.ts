/**
 * Holds a page's request routes over a cross-site iframe that may be moving to its parent's renderer. The new
 * document takes the interception of the iframe's own session, which ends with the move, and the parent's reaches it
 * only once sent after its commit. Until then the browser's session intercepts, from the pause of the iframe's
 * document request on: it sees every page's requests, and continues those that aren't the moved frame's.
 *
 * An iframe can move while its page is being restored, before the restore has listed it: its document request pauses
 * on the session kept for it, and its frame is known only by that session's record (`KeptFrame`). A move opened then
 * routes the frame's requests through the session that owns its parent frame: the page's, or a cross-site iframe's,
 * which the parent frame itself may be a same-site frame under. As the iframe's session ends,
 * `State.handedBackUnlisted` records that the frame went back to its parent, for the commit there to read once
 * something has listed it. Both end where the parent has gone.
 */
import * as Effect from "effect/Effect"
import * as Fetch from "../../cdp/Fetch.ts"
import type * as Network from "../../cdp/Network.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Urls from "../urls.ts"
import { type KeptFrame, type PageEntry, placement, type State, type TargetEntry } from "./state.ts"

export interface Move {
  /** The iframe's session when its document request paused. */
  readonly target: TargetEntry
  readonly page: PageEntry
  /** Set once the parent's session intercepts the new document. */
  done: boolean
  /** The new document's loader id, which is its request's network id. */
  readonly loader: string
  /** When the document request's pause was received: what the iframe's session said before isn't about this move. */
  readonly opened: number
  /**
   * The new document's and its frames' requests reported before the parent's session intercepted the document, and not
   * yet answered or ended, each with its frame's id. They were made under the old loaders, as are their redirects, so
   * only the browser's session pauses them.
   */
  readonly waiting: Map<string, string>
  /** For an iframe not listed since the restore that brought it back, until it is. */
  unlisted?: Unlisted | undefined
}

/** Where an iframe a restore has yet to list belongs. */
export interface Unlisted {
  readonly page: PageEntry
  /** The frame it is a child of, and what holds that frame (`KeptFrame`). */
  readonly parent: string | undefined
  readonly holder: string | undefined
  readonly between: ReadonlyArray<string>
  /** The loader of the page's document the iframe is in, which the restore commits again. */
  readonly under: string | undefined
}

const patterns = (state: State, page: PageEntry) => state.registry.intercepts(placement(page)).request

const holding = (state: State) =>
  [...state.obligations.values()].some((entry) => entry._tag === "PausedRequest" && entry.through !== undefined) ||
  [...state.undecidedPauses.values()].some((pause) => pause.through !== undefined)

/**
 * Drops the moves that are over, and sends the browser's session what the others want. Disabling sends whatever the
 * session has paused to the server, so it waits until no route has a request of its own to answer.
 */
export const sync = (state: State): void => {
  if (state.moves.size === 0 && state.browserIntercepts === "" && state.ownPauses.size === 0) return
  const held = holding(state)
  for (const [frameId, move] of state.moves) {
    // A frame that has gone takes its requests with it, whether or not the browser reports their end
    for (const [requestId, from] of move.waiting) {
      if (!state.frames.has(from) && !state.moves.has(from)) move.waiting.delete(requestId)
    }
    const frame = state.frames.get(frameId)
    // Once listed, it goes as any frame does. Until then it lasts while its parent may still be listed
    if (frame !== undefined) move.unlisted = undefined
    const gone = frame === undefined ? !parentStays(state, move.unlisted) : frame.removed
    if (move.page.ended || gone || (move.done && move.waiting.size === 0 && !held)) {
      state.moves.delete(frameId)
    }
  }
  for (const [requestId, from] of state.ownPauses) {
    if (movedFrame(state, from) === undefined) state.ownPauses.delete(requestId)
  }
  if (state.moves.size === 0 && held) return
  const moves = [...state.moves.values()]
  // A redirect of a request whose headers a route changed carries the change, whatever its URL
  const carrying = moves.some((move) => [...move.waiting.keys()].some((requestId) => state.carried.has(requestId)))
  const wanted = carrying ? ["*"] : [...new Set(moves.flatMap((move) => patterns(state, move.page)))]
  const key = wanted.length === 0 ? "" : JSON.stringify(wanted)
  if (key === state.browserIntercepts) return
  state.browserIntercepts = key
  // Started at once, so it is written before the paused document request is continued. A browser that refuses it
  // leaves the new document's first requests unrouted, and nothing else
  const on = Protocol.on(state.root())
  state.buffer.start(
    wanted.length === 0
      ? Fetch.disable().pipe(on, Effect.ignore)
      : Fetch.enable({ patterns: wanted.map((urlPattern) => ({ urlPattern, requestStage: "Request" as const })) })
        .pipe(on, Effect.ignore)
  )
}

/** The session that owns a moving frame now, or its parent's while it isn't listed. */
const ownerOf = (state: State, frameId: string, move: Move): TargetEntry | undefined => {
  const frame = state.frames.get(frameId)
  if (frame !== undefined) return frame.owner
  const unlisted = move.unlisted
  if (unlisted?.parent === undefined) return undefined
  const parent = state.frames.get(unlisted.parent)
  if (parent !== undefined) return parent.owner
  if (unlisted.holder === undefined) return unlisted.page.target
  // The holder can be a restored iframe not listed either
  const kept = state.keptFrames.get(unlisted.holder)?.target
  return state.frames.get(unlisted.holder)?.owner ?? (kept?.ended === true ? undefined : kept)
}

/** Whether an unlisted iframe's parent is listed, or what holds it is still there to list it. */
const parentStays = (state: State, unlisted: Unlisted | undefined): boolean => {
  if (unlisted?.parent === undefined) return false
  if (state.frames.has(unlisted.parent) || unlisted.holder === undefined) return true
  if (state.frames.has(unlisted.holder)) return true
  const kept = state.keptFrames.get(unlisted.holder)
  return kept !== undefined && kept.target?.ended !== true
}

const unlistedOf = ({ between, holderFrameId, loaderId, page, parentFrameId }: KeptFrame): Unlisted => ({
  page,
  parent: parentFrameId,
  holder: holderFrameId,
  between,
  under: loaderId
})

/** A pause on a page's or frame's own session: remembers it, and opens a move for an iframe's own document. */
export const ownPause = (
  state: State,
  target: TargetEntry,
  params: Fetch.RequestPausedParams,
  received: number
): void => {
  if (params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) return
  if (
    target.kind === "iframe" && target.page !== undefined && params.resourceType === "Document" &&
    params.networkId !== undefined &&
    (target.frame?.frameId === params.frameId || (target.cached === true && target.targetId === params.frameId)) &&
    patterns(state, target.page).length > 0
  ) {
    state.moves.set(params.frameId, {
      target,
      page: target.page,
      done: false,
      loader: params.networkId,
      opened: received,
      waiting: new Map(),
      unlisted: target.cached === true && target.kept !== undefined
        ? unlistedOf(target.kept)
        : undefined
    })
    sync(state)
  }
  // The browser's session pauses it again once continued, where the frame is one that may be moving
  if (params.networkId === undefined || movedFrame(state, params.frameId) === undefined) return
  state.ownPauses.set(params.networkId, params.frameId)
}

/** The id of the frame a move is open for, at or above `frameId`. */
const movedFrame = (state: State, frameId: string | undefined) => {
  let id = frameId
  while (id !== undefined && !state.moves.has(id)) id = state.frames.get(id)?.parent?.frameId
  return id
}

/** A request a page's or frame's session reports, whose redirects the browser's session may have to pause. */
export const reported = (state: State, params: Network.RequestWillBeSentParams): void => {
  if (state.moves.size === 0 || params.frameId === undefined) return
  const moved = movedFrame(state, params.frameId)
  if (moved === undefined) return
  const move = state.moves.get(moved)!
  // The frame's own requests are the new document's by their loader: the old document's aren't waited for
  if (move.done || params.requestId === move.loader) return
  if (params.frameId === moved && params.loaderId !== move.loader) return
  if (!Urls.answeredLocally(params.request.url)) move.waiting.set(params.requestId, params.frameId)
}

/** A request answered or finished, which no redirect follows and which is past the browser's session's pause. */
export const answered = (state: State, requestId: string): void => {
  if (state.moves.size === 0) return
  state.ownPauses.delete(requestId)
  failed(state, requestId)
}

/**
 * A request that is over, which no redirect follows: one reported failed, unless the page aborted it with a carried
 * header change, which waits until Chromium no longer has it (`carried.ts`). The report can be of a renderer's abort
 * that comes before the browser's session pauses the request, so its pause on its own session stays remembered.
 */
export const failed = (state: State, requestId: string): void => {
  if (state.moves.size === 0) return
  for (const move of state.moves.values()) move.waiting.delete(requestId)
  sync(state)
}

/**
 * The session to answer a pause of the browser's session for: the one that owns the moved frame now, or none for a
 * request to continue as it is, being another frame's or already paused on its own session. The caller syncs once
 * the pause is held.
 */
export const movedTo = (state: State, params: Fetch.RequestPausedParams): TargetEntry | undefined => {
  const own = params.networkId !== undefined && state.ownPauses.delete(params.networkId)
  const moved = movedFrame(state, params.frameId)
  if (moved === undefined || own) return undefined
  const move = state.moves.get(moved)!
  const owner = ownerOf(state, moved, move)
  return owner === move.target ? undefined : owner
}

/** The parent's session intercepts the frame's new document now. */
export const settled = (state: State, frameId: string): void => {
  const move = state.moves.get(frameId)
  if (move === undefined) return
  move.done = true
  sync(state)
}

/**
 * The iframe's own session reported a commit in it, so it went nowhere the parent's session has to reach. Only the
 * commit of a move's own document ends the move. A cached session's commit is heard, and folds again as the iframe is
 * listed, which can be after a later load has opened a move.
 */
export const committed = (state: State, frameId: string, loaderId: string): void => {
  state.handedBackUnlisted.delete(frameId)
  if (state.moves.get(frameId)?.loader === loaderId) end(state, frameId)
}

const end = (state: State, frameId: string): void => {
  if (state.moves.delete(frameId)) sync(state)
}

/** A cached iframe's session ended with the iframe detached, so there may be no frame to mark as handed back. */
export const handedBackCached = (state: State, kept: KeptFrame): void => {
  const unlisted = unlistedOf(kept)
  if (!kept.page.ended && parentStays(state, unlisted)) state.handedBackUnlisted.set(kept.targetId, unlisted)
}

/** Forgets the unlisted iframes, moving or handed back, that `gone` says are no longer to be listed. */
const forget = (state: State, gone: (frameId: string, unlisted: Unlisted) => boolean): void => {
  for (const [frameId, unlisted] of state.handedBackUnlisted) {
    if (gone(frameId, unlisted)) state.handedBackUnlisted.delete(frameId)
  }
  for (const [frameId, move] of state.moves) {
    if (move.unlisted !== undefined && gone(frameId, move.unlisted)) state.moves.delete(frameId)
  }
  sync(state)
}

/** A frame was removed: an unlisted iframe that is it, or is under it, goes with it. */
export const removed = (state: State, frameId: string): void => {
  if (state.moves.size === 0 && state.handedBackUnlisted.size === 0) return
  const listed = state.frames.has(frameId)
  forget(
    state,
    (id, unlisted) =>
      (id === frameId && !listed) || unlisted.parent === frameId || unlisted.holder === frameId ||
      unlisted.between.includes(frameId)
  )
}

/** An iframe's session ended or crashed, and the documents it held went with it, their iframes too. */
export const lostHolder = (state: State, frameId: string): void => {
  if (state.moves.size === 0 && state.handedBackUnlisted.size === 0) return
  forget(state, (_, unlisted) => unlisted.holder === frameId)
}

/**
 * Forgets what is kept of a page's iframes not listed yet, but of those in its document `under`: the page was left
 * again, or, with none named, the restore has no frame tree to list them from.
 */
export const dropUnlisted = (state: State, page: PageEntry, under?: string): void =>
  forget(state, (_, unlisted) => unlisted.page === page && (under === undefined || unlisted.under !== under))

/**
 * The iframe's own session saw its navigation end with nothing committed, so it stays where it was, whoever owns its
 * frame by now: a crashed renderer gives the frame back to its parent while the load goes on. The report names no load,
 * and folds again as `committed`'s does, so it ends only a move opened before it was received.
 */
export const stopped = (state: State, target: TargetEntry, frameId: string, received: number): void => {
  const move = state.moves.get(frameId)
  if (move?.target === target && received >= move.opened) end(state, frameId)
}
