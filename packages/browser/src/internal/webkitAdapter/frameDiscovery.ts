/**
 * Per-target frame discovery on stock WebKit.
 *
 * Stock WebKit emits no `Page.frameAttached` (QUIRKS.md, Q201), and a static `<iframe src>` or dynamic iframe whose
 * `src` is set before insertion emits no initial `about:blank` `Page.frameNavigated`: its first event is
 * `Network.requestWillBeSent` for the child's document, naming an unknown `frameId` with no `parentId`. WebKit's
 * `Page.getResourceTree()` already includes the new frame with its exact `parentId` before `Page.frameNavigated`
 * (including while paused at `Network.requestIntercepted`), so when a non-provisional, non-worker page target folds a
 * non-local request or navigation naming an unknown frame or parent, this module holds that target's events in wire
 * order while fetching `Page.getResourceTree()`, installs only the missing ancestry needed by each held event
 * (`FrameAdded` only, never a synthetic `InitialBlank`), and replays the held events in order.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Network from "../../webkit-stock-protocol/Network.ts"
import * as Page from "../../webkit-stock-protocol/Page.ts"
import * as Operation from "../operation.ts"
import * as Urls from "../urls.ts"
import { frameKey, type HeldFrameEvent, requestKey, type State, type TargetEntry } from "./state.ts"
import { addFrame } from "./tree.ts"

/**
 * The unknown WebKit frame id an event on `target` needs before it can fold, or `undefined` if every frame it needs is
 * already known or the event does not trigger discovery.
 */
export const unknownFrameId = (
  state: State,
  target: TargetEntry,
  method: string,
  params: unknown
): string | undefined => {
  if (target.ended || target.page.ended || target.page.provisional === target) return undefined
  switch (method) {
    case Network.requestWillBeSent.method: {
      const event = params as Network.RequestWillBeSentParams
      if (event.redirectResponse !== undefined && state.requests.has(requestKey(target.session, event.requestId))) {
        return undefined
      }
      if (event.frameId === "" || Urls.answeredLocally(event.request.url)) return undefined
      return state.frames.has(frameKey(target, event.frameId)) ? undefined : event.frameId
    }
    case Network.requestServedFromMemoryCache.method: {
      const event = params as Network.RequestServedFromMemoryCacheParams
      if (event.frameId === "" || Urls.answeredLocally(event.resource.url)) return undefined
      return state.frames.has(frameKey(target, event.frameId)) ? undefined : event.frameId
    }
    case Page.frameNavigated.method: {
      const event = params as Page.FrameNavigatedParams
      if (state.frames.has(frameKey(target, event.frame.id))) return undefined
      const parentId = event.frame.parentId
      if (parentId === undefined || parentId === "") return undefined
      return state.frames.has(frameKey(target, parentId)) ? undefined : parentId
    }
    default:
      return undefined
  }
}

/** Finds the path from `node` down to `targetId` in a resource tree. */
const findPath = (
  node: Page.FrameResourceTree,
  targetId: string,
  path: Array<Page.FrameResourceTree>
): boolean => {
  path.push(node)
  if (node.frame.id === targetId) return true
  for (const child of node.childFrames ?? []) {
    if (findPath(child, targetId, path)) return true
  }
  path.pop()
  return false
}

/**
 * Installs `missing` and any missing ancestors top-down from `tree`, emitting only `FrameAdded` (never a synthetic
 * `InitialBlank`, and never adding unrelated children from a later document before its `Page.frameNavigated` replays).
 */
const installAncestry = (
  state: State,
  target: TargetEntry,
  tree: Page.FrameResourceTree,
  missing: string
): boolean => {
  const path: Array<Page.FrameResourceTree> = []
  if (!findPath(tree, missing, path)) return false
  if (!state.frames.has(frameKey(target, path[0]!.frame.id))) return false
  for (let i = 1; i < path.length; i++) {
    const id = path[i]!.frame.id
    const key = frameKey(target, id)
    if (state.frames.has(key)) continue
    const parent = state.frames.get(frameKey(target, path[i - 1]!.frame.id))
    if (parent === undefined || parent.removed) return false
    addFrame(state, key, parent)
  }
  return state.frames.has(frameKey(target, missing))
}

/**
 * Fallback when `missing` is no longer in `Page.getResourceTree()` (e.g. a frame committed and detached before the
 * fetch ran): reconstructs its ancestry from queued `Page.frameNavigated` `id -> parentId` links starting at `index`.
 */
const installFromHeldNavigations = (
  state: State,
  target: TargetEntry,
  held: ReadonlyArray<HeldFrameEvent>,
  startIndex: number,
  missing: string
): boolean => {
  const parentById = new Map<string, string>()
  for (let i = startIndex; i < held.length; i++) {
    const item = held[i]!
    if (item.method !== Page.frameNavigated.method) continue
    const frame = (item.params as Page.FrameNavigatedParams).frame
    if (frame.parentId !== undefined && frame.parentId !== "" && !parentById.has(frame.id)) {
      parentById.set(frame.id, frame.parentId)
    }
  }
  const chain: Array<string> = []
  const seen = new Set<string>()
  let current: string | undefined = missing
  while (current !== undefined && !state.frames.has(frameKey(target, current))) {
    if (seen.has(current)) return false
    seen.add(current)
    chain.push(current)
    current = parentById.get(current)
  }
  if (current === undefined) return false
  let parent = state.frames.get(frameKey(target, current))
  if (parent === undefined || parent.removed) return false
  for (let i = chain.length - 1; i >= 0; i--) {
    parent = addFrame(state, frameKey(target, chain[i]!), parent)
  }
  return state.frames.has(frameKey(target, missing))
}

const discoverFrames = (
  state: State,
  target: TargetEntry,
  generation: number
): Effect.Effect<void> =>
  Operation.detached(
    Effect.gen(function*() {
      const fetched = yield* target.session.sendSequenced(Page.getResourceTree()).pipe(Effect.option)
      yield* state.buffer.run(() => drainFrameDiscovery(state, target, generation, fetched))
    })
  )

const drainFrameDiscovery = (
  state: State,
  target: TargetEntry,
  generation: number,
  fetched: Option.Option<{ readonly result: Page.GetResourceTreeResult; readonly received: number }>
): void => {
  const discovery = target.frameDiscovery
  if (target.discoveryGeneration !== generation || discovery === undefined || discovery.generation !== generation) {
    return
  }
  const tree = Option.isSome(fetched) ? fetched.value.result.frameTree : undefined
  const treeReceived = Option.isSome(fetched) ? fetched.value.received : Infinity
  const held = discovery.held
  const detached = new Set<string>()
  for (let index = 0; index < held.length; index++) {
    const item = held[index]!
    const missing = unknownFrameId(state, target, item.method, item.params)
    if (missing !== undefined && !detached.has(missing)) {
      const resolved = (tree !== undefined && installAncestry(state, target, tree, missing)) ||
        installFromHeldNavigations(state, target, held, index, missing)
      if (
        !resolved &&
        item.received > treeReceived &&
        !target.ended &&
        !target.page.ended &&
        target.page.provisional !== target
      ) {
        const nextGeneration = ++target.discoveryGeneration
        target.frameDiscovery = {
          generation: nextGeneration,
          held: held.slice(index),
          done: discovery.done
        }
        state.buffer.later(discoverFrames(state, target, nextGeneration))
        return
      }
    }
    target.event.handlers.apply(item.method, item.params, target.event)
    if (item.method === Page.frameDetached.method) {
      detached.add((item.params as Page.FrameDetachedParams).frameId)
    }
  }
  target.frameDiscovery = undefined
  state.buffer.onDelivered(() => Deferred.doneUnsafe(discovery.done, Effect.void))
}

/**
 * Holds a page-target event when discovery is already active on `target` or when the event names an unknown frame.
 * Returns `true` if the event was held (and must not be folded immediately), `false` otherwise.
 */
export const hold = (
  state: State,
  target: TargetEntry,
  method: string,
  params: unknown,
  received: number
): boolean => {
  if (target.frameDiscovery !== undefined) {
    target.frameDiscovery.held.push({ method, params, received })
    return true
  }
  if (unknownFrameId(state, target, method, params) === undefined) return false
  const generation = ++target.discoveryGeneration
  target.frameDiscovery = {
    generation,
    held: [{ method, params, received }],
    done: Deferred.makeUnsafe()
  }
  state.buffer.later(discoverFrames(state, target, generation))
  return true
}

/**
 * Flushes any held discovery events on `target` immediately before a target swap or target end, resolving frames from
 * queued `Page.frameNavigated` events where possible and completing `done` once the flushed facts are delivered.
 */
export const flushFrameDiscovery = (state: State, target: TargetEntry): void => {
  const discovery = target.frameDiscovery
  if (discovery === undefined) return
  target.discoveryGeneration++
  target.frameDiscovery = undefined
  const detached = new Set<string>()
  for (let index = 0; index < discovery.held.length; index++) {
    const item = discovery.held[index]!
    const missing = unknownFrameId(state, target, item.method, item.params)
    if (missing !== undefined && !detached.has(missing)) {
      installFromHeldNavigations(state, target, discovery.held, index, missing)
    }
    target.event.handlers.apply(item.method, item.params, target.event)
    if (item.method === Page.frameDetached.method) {
      detached.add((item.params as Page.FrameDetachedParams).frameId)
    }
  }
  state.buffer.onDelivered(() => Deferred.doneUnsafe(discovery.done, Effect.void))
}

/**
 * Cancels any in-flight discovery on `target` when its model is lost and about to be rebuilt from a fresh snapshot,
 * discarding held events and waking waiters immediately.
 */
export const cancelFrameDiscovery = (target: TargetEntry): void => {
  const discovery = target.frameDiscovery
  if (discovery === undefined) return
  target.discoveryGeneration++
  target.frameDiscovery = undefined
  Deferred.doneUnsafe(discovery.done, Effect.void)
}

/** Waits until any active frame discovery on `target` has drained and its facts have been delivered to the sink. */
export const waitFrameDiscovery = Effect.fnUntraced(function*(state: State, target: TargetEntry) {
  while (target.frameDiscovery !== undefined) {
    yield* Deferred.await(target.frameDiscovery.done)
  }
  yield* state.buffer.delivered
})
