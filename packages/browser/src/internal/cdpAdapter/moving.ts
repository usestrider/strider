/**
 * Holds a page's request routes over a cross-site iframe that may be moving to its parent's renderer. The new
 * document takes the interception of the iframe's own session, which ends with the move, and the parent's reaches it
 * only once sent after its commit. Until then the browser's session intercepts, from the pause of the iframe's
 * document request on: it sees every page's requests, and continues those that aren't the moved frame's.
 */
import * as Effect from "effect/Effect"
import * as Fetch from "../../cdp/Fetch.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import { type FrameEntry, type PageEntry, placement, type State, type TargetEntry } from "./state.ts"

export interface Move {
  /** The iframe's session when its document request paused. */
  readonly target: TargetEntry
  readonly page: PageEntry
  /** Set once the parent's session intercepts the new document. */
  done: boolean
  /**
   * Set once the new document has loaded. A request it made before the parent's session intercepted it can reach the
   * browser's session after that session's reply, and disabling the browser's would send it on unrouted.
   */
  loaded: boolean
}

const patterns = (state: State, page: PageEntry) => state.registry.intercepts(placement(page)).request

const holding = (state: State) =>
  [...state.obligations.values()].some((entry) => entry._tag === "PausedRequest" && entry.through !== undefined)

/**
 * Drops the moves that are over, and sends the browser's session what the others want. Disabling sends whatever the
 * session has paused to the server, so it waits until no route has a request of its own to answer.
 */
export const sync = (state: State): void => {
  const held = holding(state)
  for (const [frameId, move] of state.moves) {
    const frame = state.frames.get(frameId)
    if (move.page.ended || frame === undefined || frame.removed || (move.done && move.loaded && !held)) {
      state.moves.delete(frameId)
    }
  }
  if (state.moves.size === 0) {
    state.ownPauses.clear()
    if (held) return
  }
  const wanted = [...new Set([...state.moves.values()].flatMap((move) => patterns(state, move.page)))]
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

/** A pause on a page's or frame's own session: remembers it, and opens a move for an iframe's own document. */
export const ownPause = (state: State, target: TargetEntry, params: Fetch.RequestPausedParams): void => {
  if (params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) return
  if (
    target.kind === "iframe" && target.page !== undefined && params.resourceType === "Document" &&
    target.frame?.frameId === params.frameId && patterns(state, target.page).length > 0
  ) {
    state.moves.set(params.frameId, { target, page: target.page, done: false, loaded: false })
    sync(state)
  }
  // The browser's session pauses it again once continued
  if (state.moves.size > 0 && params.networkId !== undefined) state.ownPauses.add(params.networkId)
}

/**
 * The session to answer a pause of the browser's session for: the one that owns the moved frame now, or none for a
 * request to continue as it is, being another frame's or already paused on its own session.
 */
export const movedTo = (state: State, params: Fetch.RequestPausedParams): TargetEntry | undefined => {
  const own = params.networkId !== undefined && state.ownPauses.delete(params.networkId)
  let frame: FrameEntry | undefined = state.frames.get(params.frameId)
  while (frame !== undefined && !state.moves.has(frame.frameId)) frame = frame.parent
  if (frame === undefined || own) return undefined
  return frame.owner === state.moves.get(frame.frameId)!.target ? undefined : frame.owner
}

/** The parent's session intercepts the frame's new document now. */
export const settled = (state: State, frameId: string): void => {
  const move = state.moves.get(frameId)
  if (move === undefined) return
  move.done = true
  sync(state)
}

/** The frame committed in a session of its own, so it moved nowhere the parent's session has to reach. */
export const stayed = (state: State, frameId: string): void => {
  if (state.moves.delete(frameId)) sync(state)
}

/**
 * A session saw the frame stop loading: the moved document has loaded, or the iframe's navigation ended with nothing
 * committed, so it stays where it was.
 */
export const stopped = (state: State, target: TargetEntry, frameId: string): void => {
  const move = state.moves.get(frameId)
  const owner = state.frames.get(frameId)?.owner
  if (move === undefined) return
  if (owner !== move.target) move.loaded = true
  else if (target === move.target) return stayed(state, frameId)
  sync(state)
}
