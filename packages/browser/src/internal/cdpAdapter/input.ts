/**
 * Input on CDP: the `Input` domain's mouse, wheel, key, text and touch events, in the page's coordinates on its
 * session, or, aimed into an out-of-process frame, in that frame's on its own; HTML drags, intercepted so that
 * Strider finishes them with drag events, a held move that starts one known from the page's `dragstart`, and
 * Escape canceling one; and the elements input acts on by binding: an iframe's frame, a file input's files.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as DOM from "../../cdp/DOM.ts"
import * as Input from "../../cdp/Input.ts"
import * as Runtime from "../../cdp/Runtime.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import type * as L1Target from "../../Target.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Gestures from "../input.ts"
import * as Matrix from "../matrix.ts"
import * as Operation from "../operation.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as Evaluation from "./evaluation.ts"
import * as Geometry from "./geometry.ts"
import { macEditingCommand } from "./macEditingCommands.ts"
import { heldButton, keyCode, keyLocation, modifierBits } from "./mapping.ts"
import { dialogOpen } from "./release.ts"
import * as Responses from "./responses.ts"
import {
  closingOf,
  type DocumentEntry,
  documentOf,
  type DragEntry,
  type Event,
  frameById,
  type FrameEntry,
  frameOf,
  pageEnd,
  type PageEntry,
  pageOf,
  type PendingDrag,
  type PointerTarget,
  type PressedAt,
  realmOf,
  rendererGone,
  reportingGone,
  type State,
  type TargetEntry
} from "./state.ts"

/** Handles the verdict binding call of a pointer guard or a fill's watch. */
export const bindingCalled = (params: Runtime.BindingCalledParams, { state }: Event) => {
  if (params.name !== guardBinding) return
  const verdict = decodeVerdict(params.payload)
  if (verdict !== undefined) state.buffer.emit({ _tag: "GuardDecided", ...verdict })
}

const isLivePending = (pending: PendingDrag | undefined): pending is PendingDrag =>
  pending !== undefined && !pending.dead && !pending.source.ended && !rendererGone(pending.source)

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers.on(Input.dragIntercepted, (params, { state, target }) => {
    // Chromium hands an intercepted drag to the client, which finishes it with drag events
    if (target?.page !== undefined && !target.page.ended) {
      const pageId = target.page.id
      // Only a held move starts a drag, so it is that move's press, and no later one, whose release can finish it
      const press = state.heldMove.get(pageId)
      const stale = (state.heldButtons.get(pageId) ?? 0) === 0 ||
        (press?.id !== undefined && press.id !== state.pressedAt.get(pageId)?.id)
      const pending = state.pendingDrag.get(pageId)
      if (pending !== undefined) {
        if (pending.holding !== undefined) {
          pending.holding.push({ data: params.data, press, entered: false, at: undefined, stale })
          return
        }
        state.pendingDrag.delete(pageId)
        if (!isLivePending(pending)) return
      }
      state.drags.set(pageId, {
        data: params.data,
        press,
        ...(pending === undefined ? {} : { source: pending.source }),
        entered: false,
        at: undefined,
        stale
      })
    }
  })

/** A guard's verdict as the engine sends it; anything else, which only a broken engine sends, is dropped. */
const decodeVerdict = (payload: string): { readonly token: string; readonly blocked: string | null } | undefined => {
  try {
    const value: unknown = JSON.parse(payload)
    if (typeof value !== "object" || value === null) return undefined
    const { blocked, token } = value as { readonly token?: unknown; readonly blocked?: unknown }
    return typeof token === "string" && (blocked === null || typeof blocked === "string")
      ? { token, blocked }
      : undefined
  } catch {
    return undefined
  }
}

const mouseCommand = (
  event: Extract<Adapter.InputEvent, { _tag: "Mouse" }>,
  sent: PointerTarget
) =>
  Input.dispatchMouseEvent({
    type: event.type === "move" ? "mouseMoved" : event.type === "down" ? "mousePressed" : "mouseReleased",
    ...Matrix.local(sent, event.x, event.y),
    // Chromium starts an HTML drag only when the move names the button held.
    button: event.type === "move" ? heldButton(event.buttons) : event.button,
    buttons: event.buttons,
    clickCount: event.clickCount,
    // A mouse has no pressure sensor, so its pointer events report 0.5 while a button is held and 0 otherwise
    force: event.buttons !== 0 ? 0.5 : 0,
    modifiers: modifierBits(event.modifiers)
  })

/**
 * The drag events a mouse event of an intercepted drag sends. The move that starts the drag enters it, each later
 * move drags over, even to the same point, and the release drops it. Chromium's `drop` fires a `dragover` before the
 * `drop`, so the page sees the drag events a drag of Chromium's own fires, in the same number; only the first
 * `dragover` comes at the next move or the drop, where Chromium's own drag fires it with the `dragenter`.
 */
const dragEvents = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  drag: DragEntry,
  event: Extract<Adapter.InputEvent, { _tag: "Mouse" }>,
  sent: PointerTarget,
  dropping?: () => void
) {
  const dragEvent = (type: "dragEnter" | "dragOver" | "drop") =>
    Kit.protocol(
      Input.dispatchDragEvent({
        type,
        ...Matrix.local(sent, event.x, event.y),
        data: drag.data,
        modifiers: modifierBits(event.modifiers)
      }).pipe(Protocol.on(sent.target.session))
    )
  drag.at = { target: sent.target, ...Matrix.local(sent, event.x, event.y) }
  if (!drag.entered) {
    drag.entered = true
    yield* dragEvent("dragEnter")
    if (event.type !== "up") return
  }
  // Once the drop is sent, the drag has used up the release, whether or not the drop is answered. Until then both stay
  // on record, so that a release cut short while entering the target still owes the drop
  if (event.type === "up") {
    state.drags.delete(page.id)
    if (event.buttons === 0) releasePress(state, page)
    dropping?.()
  }
  yield* dragEvent(event.type === "up" ? "drop" : "dragOver")
})

/**
 * Where a drag's `dragCancel` goes: where its last drag event went, or else its source, or else where its press went,
 * while one of them lives.
 */
const cancelPoint = (state: State, drag: DragEntry): DragEntry["at"] => {
  const live = (target: TargetEntry) => state.targets.get(target.session) === target && !rendererGone(target)
  if (drag.at !== undefined && live(drag.at.target)) return drag.at
  const target = [drag.source, drag.press?.target].find((each) => each !== undefined && live(each))
  return target === undefined ? undefined : { target, x: -1, y: -1 }
}

const dragCancel = (drag: DragEntry, at: NonNullable<DragEntry["at"]>) =>
  Input.dispatchDragEvent({ type: "dragCancel", x: at.x, y: at.y, data: drag.data }).pipe(
    Protocol.on(at.target.session)
  )

/**
 * Cancels, before the next input, a drag that none may continue: one whose `Escape` was cut short, one whose press was
 * lost, or one announced after its gesture's release (QUIRKS.md, Q88). Chromium drops input while it is dragging, and
 * input written behind the `dragCancel` can overtake it, so the answer is waited for, and the drag stays on record until
 * it comes: with none in time, the input fails. A refusal, or a session that has ended, leaves nothing to cancel.
 */
const finishCancel = Effect.fnUntraced(function*(state: State, page: PageEntry) {
  const drag = state.drags.get(page.id)
  if (drag === undefined || (drag.canceling !== true && !drag.stale)) return
  const at = cancelPoint(state, drag) ?? { target: page.target, x: -1, y: -1 }
  yield* dragCancel(drag, at).pipe(
    Effect.catch((error) =>
      error.reason._tag === "NoReply" || Kit.isLost(error)
        ? Effect.fail(Kit.protocolError(error))
        : Effect.void
    )
  )
  if (state.drags.get(page.id) === drag) state.drags.delete(page.id)
})

/** Forgets where a page's press went, once every button is released. */
export const releasePress = (state: State, page: PageEntry) => {
  state.pressedIn.delete(page.id)
  state.pressedOn.delete(page.id)
  state.pressedAt.delete(page.id)
  state.heldOver.delete(page.id)
}

/** Whether a frame's owning renderer, or its own out-of-process target after ownership returned to its parent, is gone. */
const frameCrashed = (state: State, frame: FrameEntry): boolean => {
  if (frame.owner.ended || rendererGone(frame.owner)) return true
  const own = state.targetsById.get(frame.frameId)
  return own?.kind === "iframe" && (own.ended || rendererGone(own))
}

/**
 * The documents a held move's drag may start in, with the target owning each before the move is sent: those the press
 * and the move land in, or, where the gesture names none, every live document of the page.
 */
const dragDocuments = (
  state: State,
  page: PageEntry,
  pressed: ReadonlyArray<FrameEntry> | undefined,
  landed: ReadonlyArray<FrameEntry>
): ReadonlyArray<{ readonly document: DocumentEntry; readonly target: TargetEntry }> => {
  const frames = pressed === undefined || pressed.length === 0 || landed.length === 0
    ? [...state.frames.values()].filter((frame) => frame.page === page)
    : [...new Set([...pressed, ...landed])]
  return frames.flatMap((frame) =>
    frame.document === undefined || frameCrashed(state, frame)
      ? []
      : [{ document: frame.document, target: frame.owner }]
  )
}

/** The isolated world of Strider's page-side helpers: the drag and folder watches. */
export const utilityWorld = { _tag: "Isolated", name: "__strider_utility__" } as const

/**
 * The binding a pointer guard sends its verdict through (`Adapter.guardVerdicts`), in {@link utilityWorld} alone, so
 * the page's own scripts never see it. Chromium holds the reply to any call into a frame that is loading another
 * document until that navigation ends, but delivers a binding's call at once.
 */
export const guardBinding = "__striderGuardVerdict"

/**
 * The document generation each realm of Strider's own world watches `dragstart` in: `document.open()` keeps the
 * realm but drops the window's listeners, so a new generation is watched again.
 */
const watching = new WeakMap<object, number>()

const dragCall = (functionDeclaration: string): Adapter.EvaluationCall => ({
  functionDeclaration,
  arguments: [],
  awaitPromise: false,
  result: "value",
  userActivation: false
})

const isFatalWatchError = (error: Adapter.AdapterError): boolean => {
  if (error.reason._tag === "Gone") {
    return error.reason.reason._tag === "ConnectionLost" || error.reason.reason._tag === "ModelUnavailable"
  }
  if (error.reason._tag === "Protocol") {
    const reason = error.reason.error.reason
    return reason._tag === "NoReply" ||
      (reason._tag === "SessionEnded" && (reason.why === "connectionLost" || reason.why === "modelUnavailable"))
  }
  return false
}

/** Releases a remote object in the connection's cleanup scope so the caller never waits for its reply. */
const releaseObject = (state: State, target: TargetEntry, objectId: Runtime.RemoteObjectId) =>
  Effect.suspend(() =>
    state.cleanupScope.state._tag === "Closed" || target.ended || rendererGone(target)
      ? Effect.void
      : Runtime.releaseObject({ objectId }).pipe(
        Protocol.on(target.session),
        Effect.ignore,
        Operation.detached,
        Effect.interruptible,
        Effect.forkIn(state.cleanupScope, { startImmediately: true }),
        Effect.asVoid
      )
  )

/**
 * Watches a document for the trusted `dragstart` a held move fires, and its source, the event's first target before
 * an open shadow tree retargets it. `window` alone sees only the host of a closed shadow tree, so `watch(node,
 * pressId)` also attaches the same capture listeners to every closed `ShadowRoot` enclosing the press point (behind any
 * capture listener the page added there first) and a bubble-phase `dragstart` listener on each watched host (`r.host`,
 * behind any pre-existing listener on the host). That host bubble listener sets `w.bubbled` only when `w.source` is
 * still `e.currentTarget`, confirming the host before any `document`/ancestor bubble listener — or the host's own
 * `stopPropagation()` — can stop propagation, while staying `false` if capture on the host or a pre-existing capture
 * listener on the closed root stops `dragstart` before reaching the host's bubble listener, or if a pre-existing
 * listener on the host calls `stopImmediatePropagation()`. On a new document generation (such as `document.open()`),
 * closed-root tracking resets and the `window` capture listeners are installed again so reused roots and hosts are
 * re-registered on the next press. Chromium abandons a drag whose `dragstart` removes or hides its source, or replaces
 * its document, and fires `dragend` on the source, which a source out of the document gets itself. A document that is
 * gone, or ends meanwhile, starts no drag, so it is left out.
 */
const watchDragStart = Effect.fnUntraced(function*(state: State, document: DocumentEntry, target: TargetEntry) {
  if (target.ended || rendererGone(target)) return
  yield* Effect.gen(function*() {
    const id = yield* Evaluation.ensureRealm(state, document.id, utilityWorld)
    const realm = yield* realmOf(state, id)
    const generation = document.generation
    if (watching.get(realm) === generation) return
    yield* Evaluation.evaluateNow(
      state,
      id,
      dragCall(
        "function(){let w=globalThis.__striderDrag;if(w===undefined){" +
          "w=globalThis.__striderDrag={event:undefined,source:undefined,ended:false,bubbled:false," +
          "roots:new WeakSet(),hosts:new WeakSet(),hit:undefined,hitPress:0," +
          "end:undefined,listen:undefined,bubble:undefined,watch:undefined};" +
          "w.end=(e)=>{if(e.isTrusted)w.ended=true};" +
          "w.listen=(e)=>{if(!e.isTrusted)return;const s=e.composedPath()[0];" +
          "if(w.source!==undefined&&w.source!==s)w.source.removeEventListener('dragend',w.end,true);" +
          "if(w.event!==e){w.ended=false;w.bubbled=false}w.event=e;w.source=s;" +
          "s.addEventListener('dragend',w.end,{capture:true,once:true})};" +
          "w.bubble=(e)=>{if(e.isTrusted&&w.event===e&&w.source===e.currentTarget)w.bubbled=true};" +
          "w.watch=(node,pressId)=>{w.hit=new WeakRef(node);w.hitPress=pressId;" +
          "for(let r=node.getRootNode();r&&r!==document&&r.host!==undefined;r=r.host.getRootNode()){" +
          "if(r.mode==='closed'){if(!w.roots.has(r)){w.roots.add(r);" +
          "r.addEventListener('dragstart',w.listen,true);r.addEventListener('dragend',w.end,true);" +
          "r.host.addEventListener('dragstart',w.bubble,false)}" +
          "w.hosts.add(r.host)}}}}" +
          "w.event=undefined;w.ended=false;w.bubbled=false;w.roots=new WeakSet();w.hosts=new WeakSet();" +
          "w.hit=undefined;w.hitPress=0;" +
          "if(w.source!==undefined){w.source.removeEventListener('dragend',w.end,true);w.source=undefined}" +
          "addEventListener('dragstart',w.listen,true);addEventListener('dragend',w.end,true)}"
      )
    )
    watching.set(realm, generation)
  }).pipe(
    Effect.catchIf(
      (error) =>
        !isFatalWatchError(error) && (
          error.reason._tag === "Gone" ||
          target.ended ||
          rendererGone(target) ||
          (error.reason._tag === "Protocol" && error.reason.error.reason._tag === "SessionEnded")
        ),
      () => Effect.void
    )
  )
})

/**
 * Once per primary-button press, hit-tests the press point in `captured.target`'s root document CSS coordinates,
 * resolves the hit node into its frame's {@link utilityWorld}, and registers capture listeners on every closed
 * `ShadowRoot` enclosing it so `dragStarted` sees the inner source instead of stopping at its host.
 */
const watchPressedShadowRoots = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  captured: PointerTarget,
  press: PressedAt
) {
  if (captured.target.ended || rendererGone(captured.target)) return undefined
  const root = sessionRootFrame(state, page, captured.target)
  if (root?.document === undefined) return undefined
  return yield* Effect.gen(function*(): Effect.fn.Return<
    { readonly document: DocumentEntry; readonly target: TargetEntry } | undefined,
    Adapter.AdapterError
  > {
    const rootRealm = yield* realmOf(state, yield* Evaluation.ensureRealm(state, root.document!.id, utilityWorld))
    const { result: scrollResult } = yield* Kit.protocol(
      Runtime.evaluate({
        expression: "[window.scrollX,window.scrollY]",
        contextId: rootRealm.contextId as Runtime.ExecutionContextId,
        returnByValue: true
      }).pipe(Protocol.on(rootRealm.target.session))
    )
    const scroll: unknown = scrollResult.value
    if (!Array.isArray(scroll) || typeof scroll[0] !== "number" || typeof scroll[1] !== "number") return undefined
    const [scrollX, scrollY] = scroll as [number, number]
    const at = Matrix.local(captured, press.x, press.y)
    const hit = yield* Kit.protocol(
      DOM.getNodeForLocation({
        x: Math.floor(at.x + scrollX),
        y: Math.floor(at.y + scrollY),
        includeUserAgentShadowDOM: false,
        ignorePointerEventsNone: false
      }).pipe(Protocol.on(captured.target.session))
    )
    const hitFrame = frameOf(state, hit.frameId)
    if (hitFrame === undefined || hitFrame.page !== page || hitFrame.removed || hitFrame.owner !== captured.target) {
      return undefined
    }
    const hitDocument = hitFrame.document
    if (hitDocument === undefined || frameCrashed(state, hitFrame)) return undefined
    const hitTarget = hitFrame.owner
    yield* watchDragStart(state, hitDocument, hitTarget)
    if (hitTarget.ended || rendererGone(hitTarget)) return undefined
    const hitRealm = yield* realmOf(state, yield* Evaluation.ensureRealm(state, hitDocument.id, utilityWorld))
    const onHit = Protocol.on(hitRealm.target.session)
    const { object } = yield* Kit.protocol(
      DOM.resolveNode({
        backendNodeId: hit.backendNodeId,
        executionContextId: hitRealm.contextId as Runtime.ExecutionContextId
      }).pipe(onHit)
    )
    const objectId = object.objectId
    if (objectId === undefined) return { document: hitDocument, target: hitTarget }
    yield* Kit.protocol(
      Runtime.callFunctionOn({
        functionDeclaration: "function(id){globalThis.__striderDrag?.watch?.(this,id)}",
        objectId,
        arguments: [{ value: press.id }],
        returnByValue: true
      }).pipe(onHit)
    ).pipe(Effect.ensuring(releaseObject(state, hitRealm.target, objectId)))
    return { document: hitDocument, target: hitTarget }
  }).pipe(
    Effect.catchIf(
      (error) =>
        !isFatalWatchError(error) && (
          error.reason._tag === "Gone" ||
          captured.target.ended ||
          rendererGone(captured.target) ||
          (error.reason._tag === "Protocol" &&
            (error.reason.error.reason._tag === "Rejected" || error.reason.error.reason._tag === "SessionEnded"))
        ),
      () => Effect.succeed(undefined)
    )
  )
})

type DragStartOutcome =
  | { readonly _tag: "Started"; readonly target: TargetEntry }
  | { readonly _tag: "ClosedShadow"; readonly target: TargetEntry }
  | { readonly _tag: "Crashed"; readonly target: TargetEntry }
  | { readonly _tag: "None" }

/**
 * Drops an intercepted drag whose source crashed or ended during identification, or arms `pendingDrag` to drop a
 * late `Input.dragIntercepted` that has not arrived yet, without displacing a live drag or live `pendingDrag` from
 * another source.
 */
const dropOrphanedDrag = (state: State, page: PageEntry, source: TargetEntry) => {
  const current = state.drags.get(page.id)
  if (current !== undefined) {
    if (current.source === undefined || current.source === source) state.drags.delete(page.id)
  } else if (!page.ended) {
    const existing = state.pendingDrag.get(page.id)
    if (!isLivePending(existing) || existing.source === source) {
      state.pendingDrag.set(page.id, { source, dead: true })
    }
  }
}

/**
 * Whether a watched document fired a `dragstart` since it was last asked whose drag is owed an interception:
 * its listeners didn't cancel it, no `dragend` reached its source, and the source is still connected. When the source
 * contains the pressed hit node for `pressId` (covering direct hits, same-tree descendants, and light-DOM children
 * slotted into a draggable host) or the source's closed shadow root was watched and this `dragstart` reached the
 * host's bubble-phase listener without being refined (`w.hosts.has(s) && w.bubbled`), `Runtime.evaluate` returns `true`
 * and the move waits for `Input.dragIntercepted` directly — including when the host's own `stopPropagation()` or a
 * bubbling ancestor such as `document` stops propagation after it. Otherwise, `DOM.describeNode` checks whether the
 * source hosts a closed shadow root, falling back to `ClosedShadow` when the root was unwatched, when capture on the
 * host or a pre-existing capture listener on the closed root stopped `dragstart` before reaching the host's bubble
 * listener, or when a pre-existing listener on the host itself called `stopImmediatePropagation()`; a target whose
 * renderer crashed or ended while identifying the source is reported so an orphaned announcement can be dropped.
 */
const dragStarted = Effect.fnUntraced(function*(
  state: State,
  document: DocumentEntry,
  target: TargetEntry,
  pressId: number
) {
  let sessionEnded = false
  return yield* Effect.gen(function*(): Effect.fn.Return<DragStartOutcome, Adapter.AdapterError> {
    if (target.ended || rendererGone(target)) return { _tag: "Crashed", target }
    const id = yield* Evaluation.ensureRealm(state, document.id, utilityWorld)
    const realm = yield* realmOf(state, id)
    const on = Protocol.on(realm.target.session)
    // A context destroyed meanwhile is a realm that is gone, as an evaluation in it would report
    const mapFailure = Kit.realmFailure(realm, closingOf(state, realm))
    const failed = Effect.mapError((error: Protocol.ProtocolError) => {
      if (error.reason._tag === "SessionEnded") sessionEnded = true
      return mapFailure(error)
    })
    const { result } = yield* failed(
      Runtime.evaluate({
        expression:
          `(()=>{const w=globalThis.__striderDrag;if(w===undefined)return null;const e=w.event;const s=w.source;` +
          `const ended=w.ended===true||s?.isConnected!==true;` +
          `const hitNode=${pressId}!==0&&w.hitPress===${pressId}?w.hit?.deref():undefined;` +
          `const watched=s!==undefined&&((hitNode!==undefined&&typeof s.contains==='function'&&s.contains(hitNode))||` +
          `(w.hosts.has(s)&&w.bubbled===true));` +
          `w.event=undefined;w.ended=false;w.bubbled=false;` +
          `if(s!==undefined){s.removeEventListener('dragend',w.end,true);w.source=undefined}` +
          `if(e!==undefined){w.hit=undefined;w.hitPress=0}` +
          `return e!==undefined&&!e.defaultPrevented&&!ended?(watched?true:s):null})()`,
        contextId: realm.contextId as Runtime.ExecutionContextId,
        returnByValue: false
      }).pipe(on)
    )
    if (result.type === "boolean" && result.value === true) return { _tag: "Started", target: realm.target }
    const objectId = result.objectId
    if (objectId === undefined) return { _tag: "None" }
    const described = yield* failed(DOM.describeNode({ objectId, pierce: true, depth: 1 }).pipe(on)).pipe(
      Effect.ensuring(releaseObject(state, realm.target, objectId))
    )
    return (described.node.shadowRoots ?? []).some((root) => root.shadowRootType === "closed")
      ? { _tag: "ClosedShadow", target: realm.target }
      : { _tag: "Started", target: realm.target }
  }).pipe(
    Effect.catchIf(
      (error) =>
        error.reason._tag === "Gone" ||
        (error.reason._tag === "Protocol" && error.reason.error.reason._tag === "SessionEnded"),
      (error): Effect.Effect<DragStartOutcome> =>
        Effect.succeed(
          sessionEnded || target.ended || rendererGone(target) ||
            (error.reason._tag === "Protocol" && error.reason.error.reason._tag === "SessionEnded")
            ? { _tag: "Crashed", target }
            : { _tag: "None" }
        )
    )
  )
})

/**
 * The session pointer input aimed into a frame goes on, and the origin of that session's viewport in the page's, or,
 * for a frame that isn't only moved, the map into it. Chromium picks the target of input sent on the page's session
 * from hit-test data that includes an out-of-process frame only once the frame has been drawn; until then, input aimed
 * into it reaches the parent's iframe element. Input sent on the out-of-process frame's own session is hit-tested from
 * that frame, and goes to it while the data doesn't include it yet. So input whose points all land in frames of one
 * out-of-process session goes on that session, in the coordinates of its outermost frame; any other goes on the page's,
 * except that input that names its frame hovers and presses on that frame's session wherever its other points land.
 * Nothing hit-tests the parent documents for the frame's own session: the caller checks that the element receives the
 * pointer there first.
 */
const pointerSession = Effect.fnUntraced(function*(
  page: PageEntry,
  frame: Adapter.InputFrame | undefined,
  lands: ReadonlyArray<FrameEntry>
) {
  const onPage = { target: page.target, x: 0, y: 0 }
  if (frame === undefined || lands.length === 0) return onPage
  const owner = lands[0]!.owner
  if (owner === page.target || lands.some((each) => each.owner !== owner)) return onPage
  let root = lands[0]!
  while (root.parent !== undefined && root.parent.owner === owner) root = root.parent
  const matrix = frame.path.find((each) => each.frame === root.id)?.matrix
  if (matrix === undefined) return onPage
  return Matrix.isTranslation(matrix)
    ? { target: owner, x: matrix[2], y: matrix[5] }
    : { target: owner, x: 0, y: 0, into: Matrix.invert(matrix) }
})

/** Where pointer input that names no frame goes, and the out-of-process frame whose element its point hit, if any. */
interface Aimed extends PointerTarget {
  readonly frame?: FrameEntry | undefined
}

/**
 * The session pointer input that names no frame goes on at a point in the page's coordinates, and its origin or, for
 * a frame that isn't only moved, the map into its coordinates, from the frame's plane (`Geometry.read`). It
 * follows the rule of `pointerSession`: on a page with an out-of-process frame, each session from the page's down
 * that owns one has its frame elements' boxes read (`frameBoxes`), once in an operation, and a point outside all of
 * them goes on that session. A point inside one is hit-tested there (`DOM.getNodeForLocation`, which descends into
 * frames of the same session, so an element drawn over the frame keeps the point), and where it lands on the
 * element of a frame another session owns (`DOM.describeNode`), input goes on that session, from the element's
 * content box (`DOM.getBoxModel`). A session that owns no out-of-process frame of the page is read no further, so a
 * page without one costs no call, a point outside its out-of-process frames one call in an operation, and a point
 * inside three more for each level, and the plane's where the frame is scaled, turned, or zoomed. A point that hits
 * nothing ends the search where it is.
 */
const framelessSession = Effect.fnUntraced(function*(state: State, page: PageEntry, x: number, y: number) {
  let sent: Aimed = { target: page.target, x: 0, y: 0 }
  while (true) {
    const target = sent.target
    // Whether this session owns an out-of-process frame is read from a state that holds every event received
    // before the last reply, on any session: the protocol client hands over a reply only once those are folded, a
    // nested frame's attachment on its parent frame's session included
    // Sessions are told apart by target id: a frame's owner and its page's target needn't be one entry
    const ownsRemote = [...state.frames.values()].some((each) =>
      each.page === page && each.owner.targetId !== target.targetId && each.parent?.owner.targetId === target.targetId
    )
    if (!ownsRemote) return sent
    const boxes = yield* frameBoxes(state, page, target)
    // Boxes are padded by a pixel, as the hit test takes the pixel a point is in
    const within = (box: Box) => {
      const at = Matrix.local(sent, x, y)
      return at.x >= box[0] - 1 && at.x <= box[2] + 1 && at.y >= box[1] - 1 && at.y <= box[3] + 1
    }
    if (boxes !== undefined && !boxes.some(within)) return sent
    const on = Protocol.on(target.session)
    const found = yield* Kit.protocol(
      Effect.gen(function*() {
        // A point the session's document doesn't cover hits no node
        // It takes whole CSS pixels: the pixel the point is in
        const at = Matrix.local(sent, x, y)
        const hit = yield* DOM.getNodeForLocation({
          x: Math.floor(at.x),
          y: Math.floor(at.y),
          includeUserAgentShadowDOM: true,
          ignorePointerEventsNone: false
        }).pipe(on, Effect.catchIf((error) => error.reason._tag === "Rejected", () => Effect.succeed(undefined)))
        if (hit === undefined) return undefined
        const described = yield* DOM.describeNode({ backendNodeId: hit.backendNodeId }).pipe(on)
        const child = frameOf(state, described.node.frameId)
        if (child === undefined || child.page !== page || child.owner.targetId === target.targetId) return undefined
        const box = yield* DOM.getBoxModel({ backendNodeId: hit.backendNodeId }).pipe(on)
        return { child, hit, model: box.model }
      })
    )
    if (found === undefined) return sent
    const { child, hit, model } = found
    // The child's content box in this session's viewport, whose first corner places a frame that is only moved
    const [left, top] = model.content as unknown as [number, number]
    let matrix: Matrix.Matrix = Matrix.translation(left, top)
    if (!uprightAtSize(model)) {
      const parent = frameOf(state, hit.frameId)?.document
      if (parent === undefined) return sent
      const plane = yield* Geometry.read(state, { document: parent.id, binding: String(hit.backendNodeId) }, "frame")
      if (plane.data.matrix === null || plane.data.quads.length === 0) return sent
      matrix = plane.data.matrix
    }
    const outer = sent.into ?? Matrix.translation(-sent.x, -sent.y)
    sent = sent.into === undefined && Matrix.isTranslation(matrix)
      ? { target: child.owner, x: sent.x + matrix[2], y: sent.y + matrix[5], frame: child }
      : { target: child.owner, x: 0, y: 0, into: Matrix.compose(Matrix.invert(matrix), outer), frame: child }
  }
})

/**
 * Whether a box is drawn upright at its layout size, so nothing scales, turns, or zooms it and its origin alone places
 * what it holds.
 */
const uprightAtSize = (model: DOM.BoxModel): boolean => {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = model.border as unknown as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number
  ]
  return Math.abs(y1 - y0) < .01 && Math.abs(x3 - x0) < .01 && Math.abs(x2 - x1) < .01 && Math.abs(y2 - y3) < .01 &&
    Math.abs(x1 - x0 - model.width) <= 1 && Math.abs(y3 - y0 - model.height) <= 1
}

/** A frame element's bounds in its document's viewport: left, top, right and bottom. */
type Box = readonly [number, number, number, number]

/**
 * The boxes of the frame elements each session's document holds, read once in an operation, by page and by the
 * session's target id. A session whose boxes couldn't be read holds `undefined`, and its points are hit-tested.
 * The boxes are those of the operation's start: a frame that moves, grows or appears while an operation's events
 * are sent, as one its own input scrolls or a page's handler inserts, is where it was, so a point that has come
 * into the frame since goes on the session above it. Chromium routes that input by its own hit-test data, which
 * reaches the frame once it has been drawn, so only a frame not yet drawn misses it.
 */
const operationBoxes = new WeakMap<
  Operation.Record,
  WeakMap<PageEntry, Map<string, ReadonlyArray<Box> | undefined>>
>()

/**
 * Reads the bounds of every frame element in a session's document, open shadow roots included, and the number
 * that hold a window. A nested frame is drawn within its element, so a point outside every box is outside every
 * frame the session holds, at any depth.
 */
const frameBoxesExpression = "(()=>{const b=[];let n=0;const walk=(r)=>{for(const e of r.querySelectorAll('*')){" +
  "if(e.shadowRoot!==null)walk(e.shadowRoot);const l=e.localName;" +
  "if(l==='iframe'||l==='frame'||l==='object'||l==='embed'){if(e.contentWindow!=null)n++;" +
  "const c=e.getBoundingClientRect();b.push(c.left,c.top,c.right,c.bottom)}}};walk(document);return [n,b]})()"

/** The single outermost frame a session owns on `page`, or `undefined` when it owns none or more than one. */
const sessionRootFrame = (state: State, page: PageEntry, target: TargetEntry): FrameEntry | undefined => {
  const roots = [...state.frames.values()].filter((each) =>
    each.page === page && each.owner.targetId === target.targetId &&
    each.parent?.owner.targetId !== target.targetId
  )
  return roots.length === 1 ? roots[0]! : undefined
}

/**
 * The boxes of the frame elements in the document of a session's frame, in that session's viewport, read in Strider's
 * own world and kept for the operation (`operationBoxes`). Where they can't be trusted, it returns `undefined`: a
 * session whose frames have no single root, a document not yet known, a failed read, or fewer frame elements with a
 * window than the root frame has child frames, as when a closed shadow root hides one from the page's scripts.
 */
const frameBoxes = Effect.fnUntraced(function*(state: State, page: PageEntry, target: TargetEntry) {
  const record = Option.getOrUndefined(yield* Operation.current)
  let pages = record === undefined ? undefined : operationBoxes.get(record)
  if (record !== undefined && pages === undefined) operationBoxes.set(record, pages = new WeakMap())
  let sessions = pages?.get(page)
  if (pages !== undefined && sessions === undefined) pages.set(page, sessions = new Map())
  if (sessions?.has(target.targetId) === true) return sessions.get(target.targetId)
  const read = Effect.gen(function*() {
    const root = sessionRootFrame(state, page, target)
    if (root?.document === undefined) return undefined
    const children = [...state.frames.values()].filter((each) => each.parent === root).length
    const realm = yield* realmOf(state, yield* Evaluation.ensureRealm(state, root.document.id, utilityWorld))
    const { result } = yield* Kit.protocol(
      Runtime.evaluate({
        expression: frameBoxesExpression,
        contextId: realm.contextId as Runtime.ExecutionContextId,
        returnByValue: true
      }).pipe(Protocol.on(realm.target.session))
    )
    const value: unknown = result.value
    if (!Array.isArray(value) || typeof value[0] !== "number" || !Array.isArray(value[1])) return undefined
    const [count, flat] = value as [number, Array<unknown>]
    if (count < children || flat.length % 4 !== 0 || flat.some((each) => typeof each !== "number")) return undefined
    const boxes: Array<Box> = []
    for (let i = 0; i < flat.length; i += 4) {
      boxes.push([flat[i] as number, flat[i + 1] as number, flat[i + 2] as number, flat[i + 3] as number])
    }
    return boxes as ReadonlyArray<Box>
  }).pipe(Effect.catch(() => Effect.succeed(undefined)))
  const boxes = yield* read
  sessions?.set(target.targetId, boxes)
  return boxes
})

/** Where a page's held press went, while its session is still attached (`captured`). */
const pressTarget = (state: State, page: L1Target.NavigableId): PointerTarget | undefined => {
  const had = state.pressedOn.has(page)
  const held = captured(state, state.pressedOn, page)
  if (had && held === undefined) state.pressedAt.delete(page)
  return held
}

/**
 * Where a page's held input went, while its session is still attached and its renderer is live. A session that ends
 * or whose renderer crashes while it holds the pointer, as a frame's does when the frame is removed, crashes, or
 * navigates to another process, ends the capture, and the input after goes by its point again.
 */
const captured = (
  state: State,
  capture: Map<L1Target.NavigableId, PointerTarget>,
  page: L1Target.NavigableId
): PointerTarget | undefined => {
  const held = capture.get(page)
  if (held === undefined) return undefined
  if (state.targets.get(held.target.session) === held.target && !rendererGone(held.target)) return held
  capture.delete(page)
  return undefined
}

/**
 * The out-of-process sessions from a session up to its page's, nearest first, the page's own excluded: each is
 * found as the owner of the parent of the session's outermost frame.
 */
const sessionsAbove = (state: State, page: PageEntry, target: TargetEntry): ReadonlyArray<TargetEntry> => {
  const chain: Array<TargetEntry> = []
  let current: TargetEntry | undefined = target
  while (current !== undefined && current.targetId !== page.target.targetId) {
    const session: TargetEntry = current
    chain.push(session)
    current = [...state.frames.values()].find((each) =>
      each.page === page && each.owner.targetId === session.targetId &&
      each.parent !== undefined && each.parent.owner.targetId !== session.targetId
    )?.parent?.owner
  }
  return chain
}

/**
 * How a command's failure says its out-of-process frame has gone, if it does. A session also ends when the connection
 * or the model is lost, which says nothing of the frame.
 */
const frameLost = (error: Adapter.AdapterError): "detached" | "crashed" | undefined => {
  if (error.reason._tag !== "Protocol") return undefined
  const reason = error.reason.error.reason
  if (reason._tag !== "SessionEnded") return undefined
  return reason.why === "detached" || reason.why === "crashed" ? reason.why : undefined
}

/** What says whether a button sent to an out-of-process iframe's target is still there to release. */
const buttonHolder = (target: TargetEntry): Gestures.Holder =>
  target.ended || rendererGone(target) ? { gone: true } : target.holder ??= { gone: false }

/**
 * Tells each out-of-process session the pointer leaves, as a page's mouse input moves on to another session, that
 * it has left, and records the session the input goes on. Chromium hands `Input.dispatchMouseEvent` to the widget
 * under its point alone, never through the router that sends a real pointer's leave to the widget it left, so the
 * frame's document would keep its hover and fire no `mouseout` or `mouseleave`. A move outside the frame's
 * viewport, on its own session, gives it both, one for each level of nested frames the pointer leaves, innermost
 * first. The page's own session gets no such move: one outside its viewport would fire the leave of every element
 * holding the frame, and a `mouseout` as though the pointer had left the window, so the page's documents still miss
 * the pointer entering an out-of-process frame and see it again only where it next lands on their own session.
 */
const leaveSessions = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  to: TargetEntry,
  modifiers: number
) {
  const last = state.pointerOn.get(page.id)
  state.pointerOn.set(page.id, to)
  if (last === undefined || last.targetId === to.targetId) return
  const staying = new Set(sessionsAbove(state, page, to).map((each) => each.targetId))
  for (const left of sessionsAbove(state, page, last)) {
    if (staying.has(left.targetId)) break
    // A session that has ended or whose renderer has crashed took its frame's pointer state with it
    if (state.targets.get(left.session) !== left || rendererGone(left)) continue
    yield* Kit.protocol(
      Input.dispatchMouseEvent({ type: "mouseMoved", x: -1, y: -1, button: "none", buttons: 0, modifiers }).pipe(
        Protocol.on(left.session)
      )
    ).pipe(
      // One that goes as the pointer leaves it took that state too, unless it went with the whole page: input written
      // to a page that is closing would pass for input that closed it
      Effect.catchIf(
        (error) => frameLost(error) !== undefined,
        (error) => Effect.flatMap(pageAnswers(page), (answers) => answers ? Effect.void : Effect.fail(error))
      )
    )
  }
})

/**
 * Whether a command's failure is an out-of-process frame's session detaching from a page that lives on, as when its
 * iframe is removed or navigates to another process, with no held press elsewhere. A crashed frame stays a failure,
 * and so does a closing page, whose frames' sessions detach too. A frame that detaches or crashes takes the pointer
 * input it held with it, which is dropped and recorded as soon as the command says so: the gesture may yet fail or be
 * cut short, and owes no release of it then. Where the page or another frame holds the press, as under a drag that
 * started there, the press and the drag are left as they are, and the command's failure stands. `keys` is the key
 * events the browser accepted.
 */
const frameDetached = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  target: TargetEntry,
  error: Adapter.AdapterError,
  events: ReadonlyArray<Adapter.InputEvent>,
  keys: ReadonlyArray<Adapter.InputEvent>
) {
  if (target === page.target) return false
  const lost = frameLost(error)
  if (lost === undefined) return false
  // A press whose own frame is gone is held no longer
  const holder = pressTarget(state, page.id)
  if (holder !== undefined && holder.target !== target) return false
  Gestures.frameTookPointer(events, keys)
  // Before any wait, so that an interrupted one leaves no button the next gesture would take as held
  state.heldButtons.delete(page.id)
  state.touchCapture.delete(page.id)
  state.drags.delete(page.id)
  releasePress(state, page)
  // A crash leaves the session open, so there is no end to wait for
  if (lost === "crashed") return false
  // The reply that says the session ended can come ahead of the model's word of it
  yield* target.session.ended
  yield* Responses.waitDelivered(state, "Input.dispatchMouseEvent")
  if (rendererGone(target)) return false
  return !page.ended && page.closing === undefined
})

/**
 * Whether the page is still there once a frame's session ended. A page can be closing before the model has word of
 * it. A call into its renderer is answered only after what that was doing, so an answer says the page was still
 * there, and only the page's session ending, as it does when the page closes or the connection is lost, says it is
 * not; `onEnded` gets that end's error. Any other failure, as of the deadline on a busy page, is the call's own.
 */
const pageAnswers = (page: PageEntry, onEnded?: (error: Protocol.ProtocolError) => void) =>
  Runtime.evaluate({ expression: "0" }).pipe(
    Protocol.on(page.target.session),
    Effect.as(true),
    Effect.catch((failed) => {
      if (failed.reason._tag !== "SessionEnded") return Effect.fail(Kit.protocolError(failed))
      onEnded?.(failed)
      return Effect.succeed(false)
    })
  )

// Marks `events` acknowledged only when the post-dispatch delivery wait fails or is interrupted, never when
// `dispatchInput` succeeds, so a successful dispatch leaves no stale acknowledgment on `events`.
const waitInputDelivered = (state: State, method: string, events: ReadonlyArray<Adapter.InputEvent>) =>
  Responses.waitDelivered(state, method).pipe(
    Effect.onExit((exit) => Exit.isFailure(exit) ? Effect.sync(() => Gestures.acknowledged(events)) : Effect.void)
  )

/** Whether a key is a character held with the modifiers Chromium's access keys take, with or without Shift. */
const isAccessKey = (state: State, { key, modifiers }: Extract<Adapter.InputEvent, { readonly _tag: "Key" }>) =>
  [...key].length === 1 && modifiers.alt && modifiers.control === state.macOS && !modifiers.meta

/**
 * Input in the page's coordinates goes on the page's session; pages with child frames keep sequential acknowledgments.
 * Pointer input aimed into frames of one out-of-process session goes on that session, in its own coordinates
 * (`pointerSession`). Input that names its frame moves to its press, and presses, on the session of that frame,
 * wherever its other points land, so a drag from an out-of-process frame is held there. Pointer input that names no
 * frame goes on the session under each event's point (`framelessSession`); from a press until every button is up, or
 * from a touch's start until its end, it goes where the press or the start went, a release outside that frame included,
 * as a pointer's input stays with the element it pressed.
 *
 * Where the out-of-process frame that pointer input goes to detaches under it, removed or navigating, between an
 * answered press and what follows it included, no more pointer input is sent, the gesture's remaining keys are, and the
 * call answers how many presses it wrote. Input that isn't `guarded` answers that only once Chromium has answered its
 * press, or with a button already held; otherwise it fails with the error of the command the frame's end stopped. That
 * is for the frame that got the press, or where no press is held: where the page or another frame holds it, as under a
 * drag that started there, the call fails with that error, and the press and the drag go on.
 *
 * Chromium never answers a mouse command once the frame under its point has gone. So a held move or a release sent on
 * one session, whose point lands in a frame of a session below it, stops waiting for its answer once that frame's
 * session ends or its renderer crashes after the command was written: it counts as sent, and the gesture goes on. A
 * held move looks up the frame under its point for this (`framelessSession`), except at the last point of input that
 * names its frames, where the named frame is the one unless it has gone. A page with no out-of-process frame below the
 * command's session costs no call. A release looks up nothing: at the point of the last held move it takes the frame
 * that move found, while that frame is there, and otherwise waits for its answer.
 * A session that ended with the connection or the model lost ends no such wait: it says nothing of the command, which
 * is left to fail or be answered.
 *
 * No input follows a drag that is to be canceled until Chromium has answered its `dragCancel`: where an earlier call's
 * `Escape` was cut short, the drag's press was lost, or the drag was announced after its release, the call sends it
 * first, and again after looking up the frame under a point, as the drag can be announced meanwhile.
 *
 * A gesture's own input is delivered once its last event is answered, or is written and its session then ends. That
 * event is the last before the gesture's modifiers are put back, leaving out the release of a key the call pressed:
 * a key press is delivered at its key down, a character of several strokes at its last key down, and a release sent
 * alone at itself. A tap's start must have been answered too, and a move with a button held is delivered only once
 * answered. From then on the page going completes the call, whichever later step finds it
 * gone. Before that, the call fails with the page gone. A lost connection or model never completes a call, delivered or
 * not: neither says anything of the page, so the call fails with that as the reason the page is gone. A browser known
 * to have closed or exited took its pages with it. A crashed iframe isn't an ended session: its crash fails what waits
 * on it, and is no delivery of the input, except of the call's last command.
 *
 * A mouse, wheel, or touch command for a frame whose renderer has crashed isn't written: the call fails as where a
 * command waiting on the crash does, and owes no release of what that frame held.
 */
export const dispatchInput = Effect.fnUntraced(
  function*(
    state: State,
    id: L1Target.NavigableId,
    events: ReadonlyArray<Adapter.InputEvent>,
    frame?: Adapter.InputFrame,
    lands?: ReadonlyArray<L1Target.NavigableId>,
    guarded?: boolean
  ) {
    // Whatever fails before the first command is written sent nothing
    const page = yield* pageOf(state, id).pipe(Effect.mapError(Adapter.unsent))
    Gestures.forgetDispatch(events)
    // Nothing is sent yet, and only a press or a key counts as sent from here on
    Gestures.reached(events, 0)
    // Keys and text go to the focused element, with no hit testing
    const pointer = events.some((event) => event._tag !== "Key" && event._tag !== "InsertText")
    const landed = !pointer ? [] : yield* Effect.forEach(
      lands ?? (frame === undefined ? [] : [frame.frame]),
      (each) => frameById(state, each).pipe(Effect.mapError(Adapter.unsent))
    )
    let sent = yield* pointerSession(page, frame, landed)
    // The session of the frame the input names, where its hover and its press go: a drag's points can land in another
    // frame's session, and only the source's own says that the source has gone
    const namedFrame = frame === undefined ? undefined : landed.find((each) => each.id === frame.frame)
    const source = namedFrame === undefined ? undefined : yield* pointerSession(page, frame, [namedFrame])
    // Input that names neither a frame nor where its points land, as the page's devices send it; a locator names
    // both, having checked what its points hit
    const frameless = frame === undefined && lands === undefined
    let aimed: { readonly x: number; readonly y: number; readonly sent: Aimed } | undefined
    // The session under a point for input that names no frame, once for consecutive events at one point
    const aim = (x: number, y: number) =>
      aimed !== undefined && aimed.x === x && aimed.y === y
        ? Effect.succeed(aimed.sent)
        : framelessSession(state, page, x, y).pipe(
          // A drag announced while the page answered the lookup is canceled before the event it would have taken
          Effect.tap(() => finishCancel(state, page)),
          // A lookup or a cancellation before the call's first event is written fails with nothing sent
          Effect.mapError((error) => written ? error : Adapter.unsent(error)),
          Effect.map((found) => {
            aimed = { x, y, sent: found }
            return found
          })
        )
    // The page's own session ending under a command fails as the page gone, for the reason it ends with; a frame's
    // session ending alone is the protocol's error, which its detaching takes back below
    const protocol = (session: ProtocolClient.Session) => <A, R>(effect: Effect.Effect<A, Protocol.ProtocolError, R>) =>
      Effect.mapError(
        effect,
        (error) =>
          error.reason._tag === "SessionEnded" && session === page.target.session
            ? Kit.gone({ _tag: "Page", id: page.id }, pageEnd(state, page, error))
            : Kit.protocolError(error)
      )
    // What follows it only releases the gesture's keys and puts its modifiers back
    const finalEvent = Gestures.finalEvent(events)
    // That event was answered, or was written and its session then ended: the page took it, and its
    // handler ended the session, as a release whose handler closes the page does. Chromium never replies to such a
    // command, so the write is the evidence it was delivered. From then on the page's end is the input's outcome
    let delivered = false
    let terminal = false
    const write = <M extends string, P>(
      commands: readonly [Protocol.Command<M, P, void>, ...ReadonlyArray<Protocol.Command<M, P, void>>],
      session: ProtocolClient.Session,
      // `undefined` for a command whose write is never its delivery
      event: Adapter.InputEvent | undefined,
      onWritten?: (() => void) | undefined
    ) => {
      if (event === undefined || event !== finalEvent) {
        return protocol(session)(
          commands.length === 1 && onWritten === undefined
            ? Protocol.on(commands[0], session)
            : session.sendOrdered(commands, onWritten)
        )
      }
      let written = false
      return session.sendOrdered(commands, () => {
        written = true
        onWritten?.()
      }).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            // A crashed iframe fails what waits on it and keeps its session, which says nothing of the input. A call's
            // last command still counts, as its session ending does
            delivered ||= written && error.reason._tag === "SessionEnded" &&
              Kit.isPageGone(pageEnd(state, page, error)) &&
              (error.reason.why !== "crashed" || session === page.target.session || event === events.at(-1))
          })
        ),
        // Where keys follow, they say whether the page is still there to put them back on
        Effect.catchIf(
          () => delivered && event === events.at(-1),
          () =>
            Effect.sync(() => {
              terminal = true
            })
        ),
        protocol(session)
      )
    }
    const onPageSession = Protocol.on(page.target.session)
    const click = Gestures.singleClick(events)
    if (
      click !== undefined && state.navigables.get(page.id)?.children.size === 0 &&
      !state.interceptingDrags.has(page.id) && !state.drags.has(page.id) &&
      (state.heldButtons.get(page.id) ?? 0) === 0
    ) {
      // Move and the first press may overlap, but a modal mousedown handler can suspend a press while Chromium
      // acknowledges (and discards) a release. Wait for each press before sending its release, and finish each
      // pair before starting the next. Keep cleanup installed across the sequence: release only an open press
      // whose release hasn't been written; settle cleanly between a completed release and an unwritten next press;
      // once a release is written, cancellation must only abandon its reply, since another release would deliver
      // an extra mouseup to the page.
      yield* leaveSessions(state, page, sent.target, modifierBits(click.move.modifiers))
      let openRelease: Extract<Adapter.InputEvent, { readonly _tag: "Mouse" }> | undefined = undefined
      let releaseWritten = false
      const sendRelease = (up: Extract<Adapter.InputEvent, { readonly _tag: "Mouse" }>, final: boolean) =>
        sent.target.session.sendOrdered([mouseCommand(up, sent)], () => {
          releaseWritten = true
        }).pipe(
          Effect.catchIf(
            // Only the final pair's written release is terminal: if its handler closes the page, Chromium drops
            // its reply, so the write is the evidence the gesture completed. An earlier pair's SessionEnded leaves
            // the remaining clicks unsent and fails as Gone.
            (error) =>
              final && releaseWritten && error.reason._tag === "SessionEnded" &&
              Kit.isPageGone(pageEnd(state, page, error)),
            () =>
              Effect.sync(() => {
                terminal = true
              })
          ),
          protocol(sent.target.session)
        )
      yield* Effect.gen(function*() {
        for (let index = 0; index < click.pairs.length; index++) {
          const [down, up] = click.pairs[index]!
          const final = index === click.pairs.length - 1
          releaseWritten = false
          yield* protocol(sent.target.session)(
            sent.target.session.sendOrdered(
              index === 0 ? [mouseCommand(click.move, sent), mouseCommand(down, sent)] : [mouseCommand(down, sent)],
              () => {
                openRelease = up
                // The move, the presses, and the releases up to this pair's press
                Gestures.reached(events, 2 * index + 2)
              }
            )
          )
          yield* sendRelease(up, final)
          openRelease = undefined
          releaseWritten = false
        }
      }).pipe(
        // An open press whose release hasn't been written gets a detached release, and the next gesture waits for
        // it under its own deadline. Before the first batch writes, or between a completed release and the next
        // unwritten press, nothing is held and cleanup settles at once without sending another release. A release
        // already written whose reply was lost or abandoned stays uncertain with that pair's owed release and isn't
        // sent again here.
        Effect.onError(() =>
          Effect.suspend(() => {
            Gestures.handOver(events, openRelease === undefined ? undefined : Gestures.owing([openRelease]))
            if (releaseWritten) {
              Gestures.finished(events)
              return Effect.void
            }
            if (openRelease === undefined) {
              Gestures.settled(events)
              Gestures.finished(events)
              return Effect.void
            }
            const up = openRelease
            return sent.target.session.sendOrdered([mouseCommand(up, sent)]).pipe(
              protocol(sent.target.session),
              Effect.tap(() => Effect.sync(() => Gestures.settled(events))),
              Effect.provideService(ProtocolClient.CommandDeadline, Option.none()),
              Operation.detached,
              Effect.ignore,
              Effect.ensuring(Effect.sync(() => Gestures.finished(events))),
              Effect.forkDetach,
              Effect.asVoid
            )
          })
        )
      )
      if (!terminal && !page.ended) {
        yield* waitInputDelivered(state, "Input.dispatchMouseEvent", events)
      }
      return
    }
    let written = false
    // Chromium answered a press, or a button was held before this call: the gesture began
    let pressed = false
    // The target whose pointer command failed; a command that only prepares or follows one says nothing of the gesture
    let failedOn: TargetEntry | undefined
    const pointerOn = (target: TargetEntry) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.tapError(effect, () =>
        Effect.sync(() => {
          failedOn = target
        }))
    // Every pointer command of the gesture is written through this. A frame's crash leaves its session open and fails
    // only the commands then waiting, and Chromium may never answer a later one, so that one fails here unwritten.
    // Nothing is awaited between the check and the write
    const pointerCommand = (target: TargetEntry) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend((): Effect.Effect<A, E | Adapter.AdapterError, R> =>
        target !== page.target && rendererGone(target)
          ? Effect.fail(Kit.protocolError(
            new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "crashed" }) })
          ))
          : effect
      ).pipe(pointerOn(target))
    // The presses written, answered or not
    let presses = 0
    const pressWritten = () => {
      presses++
      Gestures.reached(events, current + 1)
    }
    // The key events the browser accepted
    const keys: Array<Adapter.InputEvent> = []
    // The event under way
    let current = 0
    // Chromium keeps a mouse command unanswered until the frame under its point has handled the event, and never
    // answers it if that frame goes first. A session that ends fails its own commands, but one sent on a session above
    // the frame's hears nothing, so a held move or a release is watched here: it stops waiting once that frame's
    // session ends or its renderer crashes, which counts as sent. This works around Chromium
    // A session that ended with the connection or the model lost says nothing of what was sent above it, which is
    // left to fail or be answered
    const gone = (target: TargetEntry) => target.ended && target.lost !== true || rendererGone(target)
    const below = (target: TargetEntry, on: TargetEntry) =>
      target.targetId !== on.targetId &&
      (on.targetId === page.target.targetId ||
        sessionsAbove(state, page, target).some((each) => each.targetId === on.targetId))
    // Input that names its frames checked what its points hit at the last one alone: a drag's steps cross others
    const checked = events.findLast((event) => event._tag === "Mouse")
    // The session below `on`, the command's own, whose frame a held move's point lands in, if any, and where input on
    // that session's own goes there, as a lookup finds it. A named frame's isn't known without one
    const landingBelow = Effect.fnUntraced(
      function*(event: { readonly x: number; readonly y: number }, on: TargetEntry) {
        if (![...state.frames.values()].some((each) => each.page === page && below(each.owner, on))) return undefined
        // Where a named frame has gone since, the point is on whatever is there now, which only a lookup tells, as for
        // a step on the way and for input that names no frame
        const named = !frameless && event.x === checked?.x && event.y === checked.y
        const others = named ? landed.filter((each) => each.owner.targetId !== on.targetId) : []
        const trusted = named && !others.some((each) => each.removed || gone(each.owner))
        const found = trusted
          ? undefined
          // A lookup that fails leaves the command to wait for its answer
          : yield* framelessSession(state, page, event.x, event.y).pipe(
            Effect.catch(() => Effect.succeed(undefined))
          )
        const owner = trusted ? others.find((each) => below(each.owner, on))?.owner : found?.target
        // One already gone isn't where the event goes
        return owner !== undefined && below(owner, on) && !gone(owner) ? { target: owner, sent: found } : undefined
      }
    )
    // A release asks the page nothing, so nothing that keeps the page from answering holds it: at the point of the
    // last held move, it waits no longer than the frame that move landed in is there (and, under a dialog, is sent on
    // that frame's session), and anywhere else it waits for its answer
    const releasedOver = (event: { readonly x: number; readonly y: number }, on: TargetEntry) => {
      const last = state.heldOver.get(page.id)
      return last !== undefined && last.x === event.x && last.y === event.y && below(last.target, on) &&
          !gone(last.target)
        ? last
        : undefined
    }
    // Sends a command and stops waiting for its answer once `over` completes. Only what happens after the write counts,
    // so the wait for that starts there
    const unlessOver = <A, E, R>(
      over: Effect.Effect<unknown> | undefined,
      send: (onWritten: (() => void) | undefined) => Effect.Effect<A, E, R>
    ): Effect.Effect<A | void, E, R> =>
      over === undefined ? send(undefined) : Effect.suspend(() => {
        const sentOff = Deferred.makeUnsafe<void>()
        return Effect.raceFirst(
          send(() => Deferred.doneUnsafe(sentOff, Effect.void)),
          Deferred.await(sentOff).pipe(Effect.andThen(over), Effect.asVoid)
        )
      })
    const whenGone = (target: TargetEntry) => state.buffer.waitFor(() => gone(target) ? true : undefined)
    const unlessGone = <A, E, R>(
      owner: TargetEntry | undefined,
      send: (onWritten: (() => void) | undefined) => Effect.Effect<A, E, R>
    ) => unlessOver(owner === undefined ? undefined : whenGone(owner), send)
    // Chromium passes a key or text sent on the page's session to the widget that has the focus, an out-of-process
    // iframe's among them, and never answers it if that widget goes first. Which widget took it isn't known, and a
    // removed iframe has lost the focus already. So once an out-of-process frame goes or loses its document after the
    // write, the page and each of those frames' renderers is asked to answer a call, which one does only after what it
    // was already doing: by then the key was handled or dropped, and it counts as sent. A page that ends or is closing
    // leaves the command to fail as it would. This works around Chromium
    const unlessFrameGone = <A, E, R>(
      send: (onWritten: (() => void) | undefined) => Effect.Effect<A, E, R>
    ): Effect.Effect<A | void, E, R> =>
      Effect.suspend(() => {
        const frames = [...state.frames.values()]
          .filter((frame) => frame.page === page && frame.owner.targetId !== page.target.targetId)
          .map((frame) => ({ frame, owner: frame.owner, document: frame.document }))
        if (frames.length === 0) return send(undefined)
        const frameGone = state.buffer.waitFor(() =>
          frames.some(({ document, frame, owner }) =>
              frame.removed || frame.owner !== owner || frame.document !== document || gone(owner)
            ) ?
            true :
            undefined
        )
        const framesAnswer = Effect.forEach(
          new Set(frames.map((each) => each.owner)),
          (owner) =>
            // A frame's session that fails the call has ended, and a crashed renderer never answers
            Effect.raceFirst(
              Runtime.evaluate({ expression: "0" }).pipe(Protocol.on(owner.session), Effect.ignore),
              whenGone(owner)
            ),
          { concurrency: "unbounded", discard: true }
        )
        const pageStays = Effect.raceFirst(
          pageAnswers(page).pipe(Effect.orElseSucceed(() => false)),
          whenGone(page.target).pipe(Effect.as(false))
        )
        return unlessOver(
          frameGone.pipe(
            Effect.andThen(Effect.all([pageStays, framesAnswer], { concurrency: "unbounded" })),
            Effect.flatMap(([stays]) =>
              stays && !page.ended && page.closing === undefined && !gone(page.target) ? Effect.void : Effect.never
            )
          ),
          send
        )
      })
    const touchCommand = (event: Extract<Adapter.InputEvent, { readonly _tag: "Touch" }>, on: Aimed) =>
      Input.dispatchTouchEvent({
        type: event.type === "start"
          ? "touchStart"
          : event.type === "move"
          ? "touchMove"
          : event.type === "end"
          ? "touchEnd"
          : "touchCancel",
        touchPoints: event.points.map((point) => ({ ...Matrix.local(on, point.x, point.y), id: point.id })),
        modifiers: modifierBits(event.modifiers)
      })
    // Chromium waits for the page to draw before it forwards a touch, and can drop one that is waiting, unanswered,
    // when a navigation replaces the page. So a tap's end is written as soon as its start is, without waiting for the
    // start's answer, and each is then answered on its own. No interruption or deadline leaves the end unwritten once
    // the start is written, which would leave the touch down. This works around Chromium
    const tapTouch = <M extends string, P>(
      on: Aimed,
      start: Protocol.Command<M, P, void>,
      end: Protocol.Command<M, P, void>,
      endEvent: Adapter.InputEvent,
      onStartAnswered: () => void,
      onEnd: () => void
    ) => {
      let startAnswered = false
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const startOut = Deferred.makeUnsafe<void, Adapter.AdapterError>()
          const starting = yield* on.target.session.sendOrdered([start], () => {
            pressWritten()
            Deferred.doneUnsafe(startOut, Effect.void)
          }).pipe(
            protocol(on.target.session),
            pointerCommand(on.target),
            Effect.tap(() =>
              Effect.sync(() => {
                startAnswered = true
                onStartAnswered()
              })
            ),
            // A start that fails unwritten fails the wait for its write
            Effect.onError((cause) => Deferred.failCause(startOut, cause)),
            Effect.interruptible,
            Effect.forkScoped({ startImmediately: true })
          )
          yield* Deferred.await(startOut)
          // One written and failed already leaves no touch to end
          const failed = starting.pollUnsafe()
          if (failed !== undefined && Exit.isFailure(failed)) return yield* failed
          onEnd()
          // Both ways of sending finish the write whatever interrupts, where `write` sends one command that isn't the
          // gesture's last with a write that can be interrupted
          const ending = yield* (endEvent === finalEvent
            ? write([end], on.target.session, endEvent)
            : on.target.session.sendOrdered([end]).pipe(protocol(on.target.session))).pipe(
              pointerCommand(on.target),
              Effect.interruptible,
              Effect.forkScoped({ startImmediately: true })
            )
          yield* restore(Fiber.join(starting).pipe(Effect.andThen(Fiber.join(ending))))
        })
      ).pipe(
        Effect.scoped,
        // The end's write says nothing of a start that was never answered, so the tap fails with the start
        Effect.tapError(() =>
          Effect.sync(() => {
            terminal = false
            if (!startAnswered) delivered = false
          })
        )
      )
    }
    // From here each event is answered before the next is sent, except a tap's end, so what was done is known too
    Gestures.answered(events, 0)
    const gesture = Effect.fnUntraced(function*(from: number, only?: "Key") {
      for (current = from; current < events.length; current++) {
        const event = events[current]!
        if (only !== undefined && event._tag !== only) continue
        written ||= event !== events[0]
        yield* finishCancel(state, page).pipe(Effect.mapError((error) => written ? error : Adapter.unsent(error)))
        switch (event._tag) {
          case "Mouse": {
            // A held press keeps input that names no frame, as one that names its frame keeps it below; an
            // intercepted drag's events go by their points, as the gesture's points land
            const holder = frameless && !state.drags.has(page.id) ? pressTarget(state, page.id) : undefined
            let hit: FrameEntry | undefined
            if (holder !== undefined) sent = holder
            else if (frameless) {
              const found = yield* aim(event.x, event.y)
              hit = found.frame
              sent = found
            }
            const previousButtons = state.heldButtons.get(page.id) ?? 0
            pressed ||= previousButtons !== 0
            // What a press holds is remembered only as it is written: one never sent leaves what was there before
            const hold = () => {
              state.heldButtons.set(page.id, event.buttons)
              if (event.type === "down" && (previousButtons & 1) === 0 && (event.buttons & 1) !== 0) {
                state.pressedAt.set(page.id, { x: event.x, y: event.y, id: ++state.pressSequence, watched: false })
              } else if ((event.buttons & 1) === 0) {
                state.pressedAt.delete(page.id)
              }
            }
            if (event.type !== "down") hold()
            if (event.type === "down" && previousButtons === 0) state.heldOver.delete(page.id)
            if (event.type === "down" && previousButtons === 0) state.pendingDrag.delete(page.id)
            const onPress = event.type !== "down" ? undefined : () => {
              pressWritten()
              hold()
              if (frameless) {
                // The frame the lookup found takes the press, as a frame the press names does; a press on the page's
                // own session lands in no frame it knows, so any of the page's documents may start its drag
                if (holder === undefined) {
                  state.pressedIn.set(page.id, hit === undefined ? [] : [hit])
                  state.pressedOn.set(page.id, sent)
                }
              } else {
                // The frame the press itself went to, not the gesture's destination
                state.pressedIn.set(page.id, namedFrame === undefined ? landed : [namedFrame])
                // A real mouse is captured by the frame its press went to, until every button is released; Chromium
                // routes input sent on the page's session by its point alone, so a held move or a release out of an
                // out-of-process frame that got the press goes on that frame's session, in its coordinates
                state.pressedOn.set(page.id, source ?? sent)
              }
            }
            // A press whose frame's session has since detached, or whose renderer has crashed, holds the pointer no
            // longer, but what follows it goes nowhere else
            const lostPress = presses > 0 && source !== undefined && source.target !== page.target &&
              (source.target.ended || rendererGone(source.target))
            // Sent on a detached session, it fails unwritten, and the gesture ends as one whose frame went away
            const captured = pressTarget(state, page.id) ?? (lostPress ? source : sent)
            const drag = state.drags.get(page.id)
            if (drag !== undefined && event.type !== "down") {
              // An intercepted HTML drag: moves are drag events, and the release drops it
              yield* dragEvents(state, page, drag, event, sent, () => Gestures.answered(events, current + 1)).pipe(
                pointerOn(sent.target)
              )
              break
            }
            // A move with a button held may start an HTML drag, which an interception lets Strider finish. Chromium
            // offers a drag to the sessions of the tab's main frame alone, wherever in the tab it starts, so the
            // interception is the page's, and its drag events go where the gesture's mouse events go
            const held = event.type === "move" && event.buttons !== 0
            if (held && !state.interceptingDrags.has(page.id)) {
              state.interceptingDrags.add(page.id)
              yield* protocol(page.target.session)(Input.setInterceptDrags({ enabled: true }).pipe(onPageSession))
            }
            if (!held) {
              // Read before the release forgets where the last held move went. The owed release of an unanswered one
              // mustn't find it, or the frame it names going could end the wait for an answer from elsewhere
              const landing = event.type === "up" ? releasedOver(event, captured.target) : undefined
              if (event.type === "up" && event.buttons === 0) state.heldOver.delete(page.id)
              // The moves before a press, and the press, go to the frame the input names
              const to = event.type === "down"
                ? source ?? sent
                : event.buttons === 0 && event.type === "move"
                ? source ?? captured
                : captured
              if (event.type !== "move" && to.target !== page.target) {
                Gestures.heldBy(events, buttonHolder(to.target))
              }
              yield* leaveSessions(state, page, to.target, modifierBits(event.modifiers))
              // Chromium asks the page which frame is under a point it can't tell from what it has drawn, and an open
              // dialog keeps the page from answering for 5 s, after which Chromium gives the release to no document.
              // So under a dialog, the release goes on the session of the frame the last held move landed in, which
              // needs no such answer. This works around Chromium. What holds the button is still `to`. Where the held
              // move's frame was named, it stays on `to`: finding where input on that frame's session goes would cost
              // every such drag a lookup, for a dialog that would have to open within the one call
              const direct = landing !== undefined && !gone(landing.target) && dialogOpen(state, page.target)
                ? landing.sent
                : undefined
              const on = direct ?? to
              let sentDirect = false
              yield* unlessGone(landing?.target, (onWritten) =>
                write(
                  [mouseCommand(event, on)],
                  on.target.session,
                  event,
                  onPress ?? (direct === undefined ? onWritten : () => {
                    sentDirect = true
                    onWritten?.()
                  })
                )).pipe(
                  // Written on the frame's own session, it fails as that session ends, which counts as sent all the same
                  Effect.catchIf((error) => sentDirect && frameLost(error) !== undefined, () => Effect.void),
                  pointerCommand(on.target)
                )
              // Only once answered, counted as sent, or written to a page it closed: until then the release may be owed,
              // to the session that has the button
              if (event.type === "up" && event.buttons === 0) releasePress(state, page)
              pressed ||= event.type === "down"
              break
            }
            // Chromium announces the drag a held move starts after the move's reply, in no fixed order with it, but
            // has fired its `dragstart` before replying: the documents the press and the move land in say whether
            // the move started a drag, and one that started is owed its announcement before the next event
            const candidates = [...dragDocuments(state, page, state.pressedIn.get(page.id), landed)]
            yield* Effect.forEach(candidates, ({ document, target }) => watchDragStart(state, document, target), {
              concurrency: "unbounded"
            })
            const press = state.pressedAt.get(page.id)
            if (press !== undefined && !press.watched && state.drags.get(page.id) === undefined) {
              const watched = yield* watchPressedShadowRoots(state, page, captured, press)
              press.watched = true
              if (watched !== undefined) {
                press.hitDocument = watched.document
                if (!candidates.some((each) => each.document === watched.document)) {
                  candidates.push(watched)
                }
              }
            } else if (press?.hitDocument !== undefined) {
              const hitFrame = press.hitDocument.frame
              if (
                hitFrame.page === page && !hitFrame.removed &&
                hitFrame.document === press.hitDocument && !frameCrashed(state, hitFrame)
              ) {
                const hitTarget = hitFrame.owner
                yield* watchDragStart(state, press.hitDocument, hitTarget)
                if (!candidates.some((each) => each.document === press.hitDocument)) {
                  candidates.push({ document: press.hitDocument, target: hitTarget })
                }
              } else {
                press.hitDocument = undefined
              }
            }
            yield* leaveSessions(state, page, captured.target, modifierBits(event.modifiers))
            const arrived = state.drags.get(page.id)
            if (arrived !== undefined) {
              const target = holder !== undefined ? yield* aim(event.x, event.y) : sent
              if (
                state.drags.get(page.id) === arrived &&
                (arrived.source === undefined || (!arrived.source.ended && !rendererGone(arrived.source))) &&
                !target.target.ended &&
                !rendererGone(target.target)
              ) {
                yield* dragEvents(state, page, arrived, event, target).pipe(pointerOn(target.target))
              }
              break
            }
            const priorPending = state.pendingDrag.get(page.id)
            const heldAnnouncements: Array<DragEntry> | undefined = priorPending === undefined ? undefined : []
            let settled = false
            const settleHeld = (consume: boolean) => {
              if (settled) return
              settled = true
              if (priorPending === undefined || heldAnnouncements === undefined) return
              priorPending.holding = undefined
              if (consume && heldAnnouncements.length > 0 && state.pendingDrag.get(page.id) === priorPending) {
                state.pendingDrag.delete(page.id)
                if (isLivePending(priorPending) && !page.ended) {
                  const latest = heldAnnouncements.at(-1)!
                  latest.source = priorPending.source
                  state.drags.set(page.id, latest)
                }
              }
            }
            const landing = yield* landingBelow(event, captured.target)
            if (landing === undefined) state.heldOver.delete(page.id)
            else state.heldOver.set(page.id, { x: event.x, y: event.y, ...landing })
            const started = yield* Effect.gen(function*() {
              if (priorPending !== undefined && heldAnnouncements !== undefined) {
                priorPending.holding = heldAnnouncements
              }
              state.heldMove.set(page.id, { ...captured, id: press?.id })
              yield* unlessGone(
                landing?.target,
                // Its session ending is never the move's delivery, the gesture's last event or not: the press it holds
                // is still to drop where its frame has gone
                (onWritten) => write([mouseCommand(event, captured)], captured.target.session, undefined, onWritten)
              ).pipe(
                pointerCommand(captured.target),
                // A page's session ending is the page gone, and a frame's is the protocol's error
                Effect.tapError((error) =>
                  (error.reason._tag === "Gone" ||
                      (error.reason._tag === "Protocol" && error.reason.error.reason._tag === "SessionEnded") ||
                      captured.target.ended || rendererGone(captured.target)) &&
                    (!isLivePending(priorPending) || captured.target === priorPending.source)
                    ? Effect.sync(() => {
                      settleHeld(false)
                      dropOrphanedDrag(state, page, captured.target)
                    })
                    : Effect.void
                )
              )
              written = true
              return yield* Effect.forEach(
                candidates,
                ({ document, target }) => dragStarted(state, document, target, press?.id ?? 0),
                { concurrency: "unbounded" }
              )
            }).pipe(
              Effect.onExit((exit) => Exit.isFailure(exit) ? Effect.sync(() => settleHeld(true)) : Effect.void)
            )
            const startedOutcome = started.find((outcome) => outcome._tag === "Started")
            if (startedOutcome !== undefined) {
              settleHeld(false)
              if (priorPending !== undefined && state.pendingDrag.get(page.id) === priorPending) {
                state.pendingDrag.delete(page.id)
              }
              const source = startedOutcome.target
              if (source.ended || rendererGone(source)) {
                dropOrphanedDrag(state, page, source)
                break
              }
              if (
                state.drags.get(page.id) === undefined &&
                heldAnnouncements !== undefined &&
                heldAnnouncements.length > 0 &&
                !page.ended
              ) {
                state.drags.set(page.id, heldAnnouncements.at(-1)!)
              }
              const owed = yield* state.buffer.waitFor(() =>
                page.ended || source.ended || rendererGone(source) ? ("ended" as const) : state.drags.get(page.id)
              )
              if (owed === "ended" || source.ended || rendererGone(source)) {
                dropOrphanedDrag(state, page, source)
                break
              }
              owed.source = source
              const target = holder !== undefined ? yield* aim(event.x, event.y) : sent
              if (state.drags.get(page.id) !== owed || source.ended || rendererGone(source)) {
                if (state.drags.get(page.id) === owed) state.drags.delete(page.id)
                break
              }
              if (target.target.ended || rendererGone(target.target)) break
              // The move that started the drag is its first drag event, at the move's own point
              yield* dragEvents(state, page, owed, event, target).pipe(pointerOn(target.target))
              break
            }
            const closedShadow = started.find((outcome) => outcome._tag === "ClosedShadow")
            if (closedShadow !== undefined) {
              settleHeld(false)
              if (priorPending !== undefined && state.pendingDrag.get(page.id) === priorPending) {
                state.pendingDrag.delete(page.id)
              }
              const source = closedShadow.target
              if (source.ended || rendererGone(source)) {
                dropOrphanedDrag(state, page, source)
                break
              }
              let current = state.drags.get(page.id)
              if (
                current === undefined &&
                heldAnnouncements !== undefined &&
                heldAnnouncements.length > 0 &&
                !page.ended
              ) {
                current = heldAnnouncements.at(-1)!
                current.source = source
                state.drags.set(page.id, current)
              } else if (current !== undefined && current.source === undefined) {
                current.source = source
              }
              if (current === undefined) {
                if (!page.ended) state.pendingDrag.set(page.id, { source, dead: false })
                break
              }
              const target = holder !== undefined ? yield* aim(event.x, event.y) : sent
              if (state.drags.get(page.id) !== current || source.ended || rendererGone(source)) {
                if (state.drags.get(page.id) === current) state.drags.delete(page.id)
                break
              }
              if (target.target.ended || rendererGone(target.target)) break
              yield* dragEvents(state, page, current, event, target).pipe(pointerOn(target.target))
              break
            }
            const crashedTarget = (priorPending !== undefined &&
                started.some((outcome) => outcome._tag === "Crashed" && outcome.target === priorPending.source)
              ? priorPending.source
              : undefined) ??
              started.find((outcome) => outcome._tag === "Crashed")?.target ??
              (captured.target.ended || rendererGone(captured.target) ? captured.target : undefined)
            if (
              crashedTarget !== undefined && (!isLivePending(priorPending) || crashedTarget === priorPending.source)
            ) {
              settleHeld(false)
              dropOrphanedDrag(state, page, crashedTarget)
              break
            }
            settleHeld(true)
            break
          }
          case "Wheel":
            // A wheel goes to what is under its point, a button held or not
            if (frameless) sent = yield* aim(event.x, event.y)
            yield* write(
              [Input.dispatchMouseEvent({
                type: "mouseWheel",
                ...Matrix.local(sent, event.x, event.y),
                deltaX: event.deltaX,
                deltaY: event.deltaY,
                modifiers: modifierBits(event.modifiers)
              })],
              sent.target.session,
              event
            ).pipe(pointerCommand(sent.target))
            break
          case "Key": {
            // A cancel holds back the keyup of its own press of Escape alone, which may never have been sent
            if (event.key === "Escape" && event.type === "down") state.escapeCanceled.delete(page.id)
            const drag = state.drags.get(page.id)
            if (event.key === "Escape" && event.type === "down" && drag !== undefined) {
              const cancel = cancelPoint(state, drag)
              if (cancel !== undefined) {
                // Escape cancels an intercepted drag, which the page sees end without a drop, and like a drag of
                // Chromium's own, the page gets no key event while it lasts; the release after it is a mouse release.
                // Chromium's `dragCancel` leaves the target's document with the drag over it, so the next drag's enter
                // fired only `dragover`: a `dragOver` outside the viewport first takes it off the target, which sees
                // `dragleave`, and the source then sees `dragend`. When the hovered target crashed while the source
                // stays live, `at` is gone and `dragCancel` goes directly to the live source.
                drag.canceling = true
                state.escapeCanceled.add(page.id)
                if (cancel === drag.at) {
                  yield* protocol(cancel.target.session)(
                    Input.dispatchDragEvent({ type: "dragOver", x: -1, y: -1, data: drag.data }).pipe(
                      Protocol.on(cancel.target.session)
                    )
                  )
                }
                yield* protocol(cancel.target.session)(dragCancel(drag, cancel))
                if (state.drags.get(page.id) === drag) state.drags.delete(page.id)
                break
              }
            }
            if (event.key === "Escape" && event.type === "up" && state.escapeCanceled.delete(page.id)) break
            const text = Option.getOrUndefined(event.text)
            const code = keyCode(event.key, event.code)
            // A key that inserts text takes its own command, if it has one, from Chromium
            const command = state.macOS && event.type === "down" && text === undefined
              ? macEditingCommand(event.key, event.modifiers)
              : undefined
            const keyEvent = Input.dispatchKeyEvent({
              type: event.type === "up" ? "keyUp" : text === undefined ? "rawKeyDown" : "keyDown",
              key: event.key,
              code: event.code,
              modifiers: modifierBits(event.modifiers),
              autoRepeat: event.autoRepeat,
              // Chromium places a key on the keypad by `isKeypad`, and reads `location` only for the left and right
              ...(keyLocation(event.code) === 3 ? { isKeypad: true } : { location: keyLocation(event.code) }),
              ...(text === undefined ? {} : { text: Redacted.make(text), unmodifiedText: Redacted.make(text) }),
              // No `nativeVirtualKeyCode`: without it, Chromium keeps the key in the page. With it, a key may run the
              // browser's shortcuts, such as `Control+T`, and on macOS an unhandled `Delete` can open `chrome://help`.
              ...(code === undefined ? {} : { windowsVirtualKeyCode: code }),
              ...(command === undefined ? {} : { commands: [command] })
            })
            // Chromium matches an element's `accesskey` on the `char` a person's key press sends after its key down.
            // `isSystemKey` keeps it from typing or firing `keypress` where no element matches. Written with the key
            // down, so nothing comes between them
            const accessKey = event.type === "down" && text === undefined && isAccessKey(state, event)
            Gestures.reached(events, current + 1)
            yield* unlessFrameGone((onWritten) =>
              write(
                accessKey
                  ? [
                    keyEvent,
                    Input.dispatchKeyEvent({
                      type: "char",
                      modifiers: modifierBits(event.modifiers),
                      autoRepeat: event.autoRepeat,
                      text: Redacted.make(event.key),
                      unmodifiedText: Redacted.make(event.key),
                      isSystemKey: true
                    })
                  ]
                  : [keyEvent],
                page.target.session,
                event,
                onWritten
              )
            )
            keys.push(event)
            break
          }
          case "InsertText":
            yield* unlessFrameGone((onWritten) =>
              write([Input.insertText({ text: Redacted.make(event.text) })], page.target.session, event, onWritten)
            )
            break
          case "Touch": {
            if (frameless) {
              const first = event.points[0]
              sent = captured(state, state.touchCapture, page.id) ??
                (first === undefined ? { target: page.target, x: 0, y: 0 } : yield* aim(first.x, first.y))
              if (event.type === "end" || event.type === "cancel") state.touchCapture.delete(page.id)
              else state.touchCapture.set(page.id, sent)
            }
            // A touch that moves or ends was started by a call before this one, or by an event of this one
            pressed ||= event.type !== "start"
            const next = events[current + 1]
            if (event.type === "start" && next?._tag === "Touch" && next.type === "end") {
              const start = current
              yield* tapTouch(
                sent,
                touchCommand(event, sent),
                touchCommand(next, sent),
                next,
                () => {
                  pressed = true
                  Gestures.answered(events, start + 1)
                },
                () => {
                  // The loop goes on after the end, which counts as answered below
                  current++
                  if (frameless) state.touchCapture.delete(page.id)
                }
              )
              break
            }
            yield* write(
              [touchCommand(event, sent)],
              sent.target.session,
              event,
              event.type === "start" ? pressWritten : undefined
            ).pipe(pointerCommand(sent.target))
            pressed ||= event.type === "start"
            break
          }
        }
        // Answered, counted as sent with its iframe gone, or handled with nothing to send
        Gestures.answered(events, current + 1)
        delivered ||= events[current] === finalEvent
      }
    })
    let frameEnded = false
    yield* gesture(0).pipe(
      Effect.catch(Effect.fnUntraced(function*(error) {
        const detached = failedOn !== undefined &&
          (yield* frameDetached(state, page, failedOn, error, events, keys))
        // With no guard to say what landed, only a gesture that had begun can count as sent
        if (!detached || (guarded !== true && !pressed) || !(yield* pageAnswers(page))) {
          return yield* Effect.fail(error)
        }
        frameEnded = true
        // The keys that follow go to the page, which still holds what the gesture pressed or lifted around it
        yield* gesture(current + 1, "Key")
      })),
      // Once the gesture is delivered, the page going ends the call, whichever later step finds it gone. A crashed
      // iframe or a deadline says nothing of the page going, and a busy page would hold the question
      Effect.catch(Effect.fnUntraced(function*(error) {
        if (!delivered) return yield* Effect.fail(error)
        // The page's own session ended under a command, or else an iframe's ended, as it does when the page closes
        const lost = frameLost(error)
        if (error.reason._tag === "Gone") {
          if (!Kit.isPageGone(error.reason.reason)) return yield* Effect.fail(error)
        } else {
          if (
            lost === "crashed" || error.reason._tag !== "Protocol" || error.reason.error.reason._tag !== "SessionEnded"
          ) return yield* Effect.fail(error)
          let ended: Protocol.ProtocolError | undefined
          const answers = !page.ended && (yield* pageAnswers(page, (failed) => {
            ended = failed
          }).pipe(Effect.orElseSucceed(() => true)))
          if (answers) return yield* Effect.fail(error)
          const reason = pageEnd(state, page, ended)
          if (!Kit.isPageGone(reason)) return yield* Effect.fail(Kit.gone({ _tag: "Page", id: page.id }, reason))
        }
        terminal = true
      }))
    )
    if (events.length > 0 && !terminal && !page.ended) {
      yield* waitInputDelivered(state, "Input.dispatchInput", events)
    }
    if (frameEnded) return { presses }
  },
  (effect, state, id) =>
    Kit.reportingLost(
      effect,
      id,
      state,
      state.endedPages,
      // A lost model was the page's where its own session ended with it. The command fails ahead of the model's word
      // of that end, so ask the session, unless the model has already ended the page and recorded why
      Effect.suspend(() => {
        const page = state.pages.get(id)
        return page === undefined
          ? Effect.succeed(state.endedPages.get(id)?._tag === "ModelUnavailable")
          : pageAnswers(page).pipe(
            Effect.map((answers) => !answers),
            // A question that fails says nothing of the page, so the command's failure stands
            Effect.orElseSucceed(() => false)
          )
      })
    )
)

export const contentFrame = Effect.fnUntraced(function*(state: State, node: Adapter.NodeBinding) {
  const document = yield* documentOf(state, node.document)
  const { owner, page } = document.frame
  const described = yield* Kit.protocol(
    DOM.describeNode({ backendNodeId: Number(node.binding) as DOM.BackendNodeId }).pipe(Protocol.on(owner.session))
  ).pipe(reportingGone(state, page, owner.session === page.target.session, node.document))
  const frame = frameOf(state, described.node.frameId)
  if (frame === undefined) return Option.none()
  yield* Responses.waitDelivered(state, "DOM.describeNode")
  return frame.removed ? Option.none() : Option.some(frame.id)
})

// The focused element of the document, or of the shadow root it is called on, through open shadow roots. It takes the
// getters from the prototypes, since a page's named elements can shadow the properties.
const openFocus = "function() {" +
  "const get = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get;" +
  "const shadow = get(Element, 'shadowRoot');" +
  "const within = get(ShadowRoot, 'activeElement');" +
  "let active = this instanceof ShadowRoot ? within.call(this) : get(Document, 'activeElement').call(document);" +
  "for (let root; active !== null && (root = shadow.call(active)) !== null && within.call(root) !== null;)" +
  " active = within.call(root);" +
  "return active }"

let focusGroups = 0

/**
 * The deepest focused element of a document. A page script can't see into a closed shadow root, so each element the
 * script reaches is described over CDP, which can, and the script continues in the closed root it has. A root in
 * which nothing is focused leaves the focus on its host.
 */
export const focusedElement = Effect.fnUntraced(
  function*(state: State, id: L1Target.DocumentId, world: Adapter.World) {
    const realm = yield* Evaluation.realm(state, id, world).pipe(
      Effect.flatMap((realm) => realmOf(state, realm))
    )
    const { owner, page } = (yield* documentOf(state, id)).frame
    const on = Protocol.on(realm.target.session)
    const objectGroup = `__strider_focus_${++focusGroups}`
    // A closing connection owns teardown of its realms; never start unowned work or wait here
    const release = Effect.suspend(() =>
      state.cleanupScope.state._tag === "Closed" ? Effect.void : Runtime.releaseObjectGroup({ objectGroup }).pipe(
        on,
        Effect.ignore,
        Operation.detached,
        Effect.interruptible,
        Effect.forkIn(state.cleanupScope, { startImmediately: true }),
        Effect.asVoid
      )
    )
    const walk = Effect.gen(function*() {
      let root: Runtime.RemoteObjectId | undefined
      let focused: DOM.Node | undefined
      while (true) {
        const { result } = yield* Runtime.callFunctionOn({
          functionDeclaration: openFocus,
          objectGroup,
          ...(root === undefined ? { uniqueContextId: realm.uniqueId } : { objectId: root })
        }).pipe(on)
        if (result.objectId === undefined) return focused
        focused = (yield* DOM.describeNode({ objectId: result.objectId, depth: 1, pierce: true }).pipe(on)).node
        const closed = focused.shadowRoots?.find((shadow) => shadow.shadowRootType === "closed")
        if (closed === undefined) return focused
        const { object } = yield* DOM.resolveNode({
          backendNodeId: closed.backendNodeId,
          executionContextId: realm.contextId as Runtime.ExecutionContextId,
          objectGroup
        }).pipe(on)
        if (object.objectId === undefined) return focused
        root = object.objectId
      }
    })
    const focused = yield* Kit.protocol(walk).pipe(
      reportingGone(state, page, owner.session === page.target.session, id),
      Effect.ensuring(release)
    )
    yield* Responses.waitDelivered(state, "DOM.describeNode")
    return focused === undefined
      ? Option.none()
      : Option.some({ localName: focused.localName, node: { document: id, binding: String(focused.backendNodeId) } })
  }
)

export const setInputFiles = Effect.fnUntraced(
  function*(state: State, node: Adapter.NodeBinding, files: ReadonlyArray<string>) {
    const document = yield* documentOf(state, node.document)
    const { owner, page } = document.frame
    yield* setFileInputFiles(state, document, Number(node.binding), files).pipe(
      reportingGone(state, page, owner.session === page.target.session, node.document)
    )
    yield* Responses.waitDelivered(state, "DOM.setFileInputFiles")
  }
)

// Defines, once in a document's isolated world, `__striderFolderWatch(input)`: a promise that settles when the input
// has taken a folder's files, or `null` when the input takes files rather than a folder. A trusted `input`, `change`
// or `cancel` from the input itself settles it, in a task of its own, so the page's own `input` and `change`
// listeners have run by then. Chromium lists the folder through a file chooser, and fires `input` and then `change`
// once it has, even for the files the input already held; `cancel` follows only when the browser declines to list
// the folder (`FileInputType::FilesChosen` and `FileChooser::DidChooseFiles` in Chromium 155). The listeners on the
// window capture, and are installed as the document is created, before any page script runs: the first in the
// event's path, and out of page script's reach, which sees neither this world's functions nor its
// `addEventListener`. `input` is composed, so from an input in open shadow trees it reaches the window with the input
// on its path. `document.open()` keeps the realm, and so the helper, but drops the window's listeners, so each wait
// adds them again: the same listener is added at most once, so one still in place keeps its place first, and one the
// document dropped comes back, behind any the page added since. `change` and `cancel` aren't composed, so for an input
// in a shadow tree the wait also listens for `cancel` on the input's root; a closed shadow root above the input hides
// it from the window's path, so under one the wait listens for all three there. Those root listeners are added as the
// wait is armed, behind any the page added there first, and the root keeps them while any wait in it is armed.
const folderWatch = "{const g=globalThis;let s=g.__striderFolderWatch;if(s===undefined){const w=new Set();" +
  "const roots=new Map();const later=(f)=>{const c=new MessageChannel();c.port1.onmessage=()=>{c.port1.close();" +
  "f()};c.port2.postMessage(null)};" +
  "const settle=(e)=>{if(!e.isTrusted||w.size===0)return;const p=e.composedPath();" +
  "for(const x of w)if(p.includes(x.i))x.d()};" +
  "const on=()=>{for(const t of ['input','change','cancel'])addEventListener(t,settle,true)};" +
  "const closed=(r)=>{for(;r!==document&&r.host!==undefined;r=r.host.getRootNode())if(r.mode==='closed')" +
  "return true;return false};" +
  "s=g.__striderFolderWatch=(i)=>{on();if(!i.hasAttribute('webkitdirectory'))return null;" +
  "const r=i.getRootNode();const types=r===document?[]:closed(r)?['input','change','cancel']:['cancel'];" +
  "return new Promise((resolve)=>{const x={i,d:()=>{if(!w.delete(x))return;if(types.length>0){" +
  "const n=roots.get(r)-1;if(n===0){roots.delete(r);for(const t of types)r.removeEventListener(t,settle,true)}" +
  "else roots.set(r,n)}later(resolve)}};w.add(x);if(types.length>0){roots.set(r,(roots.get(r)??0)+1);" +
  "for(const t of types)r.addEventListener(t,settle,true)}})};on()}}"

// A fill's watch needs to see a `beforeinput`, or an empty fill's `keydown`, that the page cancels even when an
// earlier listener of the page's stops it, so the window listens from the document's creation, ahead of the page's
// scripts, and hands the events to the watch while there is one. `document.open()` drops the listeners, so each watch
// adds them again, then behind any the page added since. In a document that was already open they come behind the
// page's from the start: the watch then sees less, and nothing claims otherwise.
const insertionObserver = "{const g=globalThis;const k=Symbol.for('@usestrider/browser/insertion');" +
  "if(g[k]===undefined){let f=null;const h=(e)=>{if(f!==null)f(e)};" +
  "const on=()=>{for(const t of ['keydown','beforeinput','input'])addEventListener(t,h,true)};" +
  "g[k]=(o)=>{f=o;on()};on()}}"

/** The script each page and frame target runs as its documents are created, in {@link utilityWorld}. */
export const folderWatchScript = `${folderWatch};${insertionObserver};undefined`

const folderTaken = `function(){${folderWatch};return globalThis.__striderFolderWatch(this)}`

let fileInputGroups = 0

// The rejection of a wait whose document ended: the frame navigated, or the page closed
const contextEnded = (error: Protocol.ProtocolError) =>
  error.reason._tag === "Rejected" && error.reason.code === -32000 &&
  (error.reason.description === "Execution context was destroyed." ||
    error.reason.description === "Inspected target navigated or closed")

/**
 * Sets a file input's files, and returns once the input holds them. For an input that takes a folder
 * (`webkitdirectory`), Chromium answers `DOM.setFileInputFiles` as it starts listing the folder, and sets `files`
 * when the listing ends, then fires `input` and `change`, or `cancel` when the browser declines to list it. So a
 * wait armed before the command, in {@link utilityWorld}, settles on that event from the input, once the page's
 * listeners for it have run. Its window listeners see it before the page's own, unless `document.open()` replaced
 * the document or Strider attached after the page's listeners were added; a `cancel` from an input in a shadow tree,
 * and any of the three under a closed shadow root, it sees on the input's root, behind any listener the page added
 * there first (`folderWatch`). An event the page stops before the wait sees it leaves the wait to the call's
 * deadline. An input that takes files holds them by the command's reply. Once the files are set, a document that went
 * away while the folder was listed ends the wait.
 */
export const setFileInputFiles = Effect.fnUntraced(
  function*(state: State, document: DocumentEntry, backendNodeId: number, files: ReadonlyArray<string>) {
    const on = Protocol.on(document.frame.owner.session)
    const set = DOM.setFileInputFiles({ files: [...files], backendNodeId: backendNodeId as DOM.BackendNodeId })
      .pipe(on)
    if (files.length === 0) return yield* Kit.protocol(set)
    const realm = yield* realmOf(state, yield* Evaluation.ensureRealm(state, document.id, utilityWorld))
    const objectGroup = `__strider_files_${++fileInputGroups}`
    yield* Kit.protocol(
      Effect.gen(function*() {
        const { object } = yield* DOM.resolveNode({
          backendNodeId: backendNodeId as DOM.BackendNodeId,
          executionContextId: realm.contextId as Runtime.ExecutionContextId,
          objectGroup
        }).pipe(on)
        const armed = object.objectId === undefined ? undefined : (yield* Runtime.callFunctionOn({
          functionDeclaration: folderTaken,
          objectId: object.objectId,
          objectGroup,
          returnByValue: false
        }).pipe(on)).result.objectId
        yield* set
        if (armed !== undefined) {
          // A document that went away while the folder was listed ends the wait: its files were set
          yield* Runtime.awaitPromise({ promiseObjectId: armed }).pipe(
            on,
            Effect.asVoid,
            Effect.catchIf(contextEnded, () => Effect.void)
          )
        }
      }).pipe(
        Effect.ensuring(Runtime.releaseObjectGroup({ objectGroup }).pipe(on, Effect.ignore, Operation.detached))
      )
    )
  }
)
