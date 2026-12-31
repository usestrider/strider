/**
 * Input on BiDi: WebDriver actions, consecutive events of one kind in one batch; files set on an input; and the
 * frame an iframe element holds.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Input from "../../bidi-protocol/Input.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as Keyboard from "../../Keyboard.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import { isPublicSuffix } from "../cookiePublicSuffix.ts"
import * as Keys from "../keys.ts"
import * as Matrix from "../matrix.ts"
import * as Operation from "../operation.ts"
import * as WorldNames from "../worldNames.ts"
import * as Evaluation from "./evaluation.ts"
import * as Geometry from "./geometry.ts"
import { buttons, keyValue } from "./mapping.ts"
import {
  certainEnd,
  closingOf,
  closingReason,
  type DocumentEntry,
  documentOf,
  navigableById,
  type NavigableEntry,
  navigableOf,
  realmOf,
  reportingGone,
  sendInRealm,
  type State
} from "./state.ts"

/** A context pointer input goes on, the origin of its viewport in the page's coordinates, and its size. */
export interface PointerTarget {
  readonly navigable: NavigableEntry
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  /** For a frame that isn't simply translated, the map from the page's coordinates to the context's. */
  readonly into?: Matrix.Matrix | undefined
  /** The context whose frame element the point was found in, for input that names no frame. */
  readonly above?: PointerTarget | undefined
}

/** A context whose viewport `matrix` maps to the page's coordinates. */
const targetAt = (
  navigable: NavigableEntry,
  matrix: Matrix.Matrix,
  above?: PointerTarget,
  width = Infinity,
  height = Infinity
): PointerTarget => ({
  navigable,
  ...(Matrix.isTranslation(matrix)
    ? { x: matrix[2], y: matrix[5] }
    : { x: 0, y: 0, into: Matrix.invert(matrix) }),
  width,
  height,
  ...(above === undefined ? {} : { above })
})

/** The map from a target's viewport to the page's coordinates. */
const matrixOf = (target: PointerTarget): Matrix.Matrix =>
  target.into === undefined ? Matrix.translation(target.x, target.y) : Matrix.invert(target.into)

/**
 * Where pointer input meant for a frame goes, named or found under its point: the outermost context of the frame's
 * site, at the point mapped into it. Firefox takes a point sent to a frame's context as if CSS had moved no frame
 * between it and that outermost one, and takes the outermost context's points as drawn.
 */
const delivered = (target: PointerTarget): PointerTarget => {
  let at = target
  while (at.above !== undefined && siteOfContext(at.navigable) === siteOfContext(at.above.navigable)) at = at.above
  return at
}

/**
 * The context pointer input that names no frame goes on at a point in the page's coordinates, and its origin.
 * Firefox delivers page coordinates into a frame of the page's site but not into a cross-site one, so in a context
 * holding a frame whose origin isn't its parent's (`crossesOrigin`) the boxes of its frame elements are read
 * (`frameBoxes`), once in an operation, and a point outside all of them stays in that context. A point inside one is
 * hit-tested in a sandbox, through open shadow roots, so an element drawn over the frame keeps the point, and where
 * it lands on a frame's element, the search goes on in that frame's context, from the element's content box, or from
 * its plane (`Geometry.read`) where it isn't only moved. What is found is then reached as a named frame is
 * (`delivered`). A frame of the context's site that holds no cross-site frame needs neither: the context reaches it as
 * it is, so the search ends before reading its plane, which Firefox can't read for every frame. A context holding none
 * costs no call, a point outside its frames one call in an operation, and a point inside one more for each level; a
 * point that hits no frame element ends the search where it is.
 */
const framelessContext = Effect.fnUntraced(function*(state: State, page: NavigableEntry, x: number, y: number) {
  // The frame tree read here holds every event received before the reply the caller acted on: the protocol client
  // hands over a reply only once those are folded, a frame's commit included
  let sent = targetAt(page, Matrix.translation(0, 0))
  while (crossesOrigin(sent.navigable)) {
    const boxes = yield* frameBoxes(state, page, sent.navigable)
    const at = Matrix.local(sent, x, y)
    const within = (box: Box) => at.x >= box[0] && at.x <= box[2] && at.y >= box[1] && at.y <= box[3]
    if (boxes !== undefined && !boxes.some(within)) break
    const reply = yield* Kit.protocol(state.send(Script.callFunction({
      functionDeclaration: hitFrame,
      target: { context: sent.navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
      arguments: [{ type: "number", value: at.x }, { type: "number", value: at.y }],
      awaitPromise: false,
      resultOwnership: "none",
      serializationOptions: { maxDomDepth: 0 }
    })))
    const value = reply.type === "success" && reply.result.type === "array" ? reply.result.value : undefined
    const [window, element, moved, ...box] = value ?? []
    const numbers = box.map((each) => each.type === "number" && typeof each.value === "number" ? each.value : NaN)
    const child = window?.type === "window" ? navigableOf(state, window.value.context) : undefined
    if (child === undefined || child.page !== page || numbers.length !== 4 || numbers.some(Number.isNaN)) break
    let matrix = Matrix.translation(numbers[0]!, numbers[1]!)
    if (moved?.type !== "boolean" || !moved.value) {
      // A frame of the context's site that holds no cross-site one is reached from the context, as Firefox places the
      // point, so no plane is needed
      if (siteOfContext(child) === siteOfContext(sent.navigable) && !crossesSite(child)) break
      const document = sent.navigable.document
      if (document === undefined || element?.type !== "node" || element.sharedId === undefined) break
      const plane = yield* Geometry.read(state, { document: document.id, binding: element.sharedId }, "frame").pipe(
        Effect.mapError((error) =>
          error.reason._tag === "Unsupported"
            ? Kit.unsupported("boundingBox.frameTransforms", error.reason.hint)
            : error
        )
      )
      if (plane.data.matrix === null || plane.data.quads.length === 0) break
      matrix = plane.data.matrix
    }
    sent = targetAt(child, Matrix.compose(matrixOf(sent), matrix), sent, numbers[2]!, numbers[3]!)
  }
  return delivered(sent)
})

/** A frame element's bounds in its document's viewport: left, top, right and bottom. */
type Box = readonly [number, number, number, number]

/**
 * The boxes of the frame elements each context's document holds, read once in an operation, by page and by
 * context. A context whose boxes couldn't be read holds `undefined`, and its points are hit-tested. The boxes are
 * those of the operation's start: a frame that moves, grows or appears while an operation's events are sent, as
 * one its own input scrolls or a page's handler inserts, is where it was, so a point that has come into the frame
 * since goes to the context above it, which Firefox doesn't deliver into a cross-site frame.
 */
const operationBoxes = new WeakMap<
  Operation.Record,
  WeakMap<NavigableEntry, Map<NavigableEntry, ReadonlyArray<Box> | undefined>>
>()

/**
 * The number of frame elements in a document that hold a window, then the bounds of each frame element, open
 * shadow roots included. A nested frame is drawn within its element, so a point outside every box is outside every
 * frame the document holds, at any depth.
 */
const readFrameBoxes = `() => {
  const boxes = []
  let windows = 0
  const walk = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot !== null) walk(element.shadowRoot)
      const name = element.localName
      if (name !== "iframe" && name !== "frame" && name !== "object" && name !== "embed") continue
      if (element.contentWindow != null) windows++
      const rect = element.getBoundingClientRect()
      boxes.push(rect.left, rect.top, rect.right, rect.bottom)
    }
  }
  walk(document)
  return [windows, ...boxes]
}`

/**
 * The boxes of the frame elements in a context's document, in its viewport, read in Strider's own sandbox and kept
 * for the operation (`operationBoxes`). Where they can't be trusted, it returns `undefined`: a failed read, or fewer
 * frame elements with a window than the context has child contexts, as when a closed shadow root hides one from the
 * page's scripts.
 */
const frameBoxes = Effect.fnUntraced(function*(state: State, page: NavigableEntry, navigable: NavigableEntry) {
  const record = Option.getOrUndefined(yield* Operation.current)
  let pages = record === undefined ? undefined : operationBoxes.get(record)
  if (record !== undefined && pages === undefined) operationBoxes.set(record, pages = new WeakMap())
  let contexts = pages?.get(page)
  if (pages !== undefined && contexts === undefined) pages.set(page, contexts = new Map())
  if (contexts?.has(navigable) === true) return contexts.get(navigable)
  const boxes = yield* Kit.protocol(state.send(Script.callFunction({
    functionDeclaration: readFrameBoxes,
    target: { context: navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
    arguments: [],
    awaitPromise: false,
    resultOwnership: "none"
  }))).pipe(
    Effect.map((reply): ReadonlyArray<Box> | undefined => {
      const value = reply.type === "success" && reply.result.type === "array" ? reply.result.value : undefined
      const numbers = (value ?? []).map((each) =>
        each.type === "number" && typeof each.value === "number" ? each.value : NaN
      )
      const [windows, ...flat] = numbers
      if (
        windows === undefined || numbers.some(Number.isNaN) || flat.length % 4 !== 0 ||
        windows < navigable.children.size
      ) return undefined
      const boxes: Array<Box> = []
      for (let i = 0; i < flat.length; i += 4) boxes.push([flat[i]!, flat[i + 1]!, flat[i + 2]!, flat[i + 3]!])
      return boxes
    }),
    Effect.catch(() => Effect.succeed(undefined))
  )
  contexts?.set(navigable, boxes)
  return boxes
})

/**
 * The site of a context's document, which is what Firefox puts in one process: a document at `about:` or `data:` is in
 * its parent's.
 */
const siteOfContext = (navigable: NavigableEntry): string | undefined => {
  const url = navigable.document?.url
  const parsed = url === undefined || url.startsWith("about:") || url.startsWith("data:") ? null : URL.parse(url)
  if (parsed === null) return navigable.parent === undefined ? undefined : siteOfContext(navigable.parent)
  const origin = URL.parse(parsed.origin)
  if (origin === null) return parsed.protocol
  const host = origin.hostname
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return `${origin.protocol}//${host}`
  const labels = host.split(".")
  let from = labels.length - 1
  while (from > 0 && isPublicSuffix(labels.slice(from).join("."))) from--
  return `${origin.protocol}//${labels.slice(from).join(".")}`
}

/** Where pointer input goes for a frame its caller names, with the contexts above it from the frame's path. */
const namedTarget = (
  state: State,
  page: NavigableEntry,
  frame: Adapter.InputFrame | undefined
): PointerTarget => {
  const onPage = targetAt(page, Matrix.translation(0, 0))
  const target = frame === undefined ? undefined : state.navigablesById.get(frame.frame)
  if (frame === undefined || target === undefined) return onPage
  let at = onPage
  for (const step of frame.path) {
    const navigable = state.navigablesById.get(step.frame)
    if (navigable === undefined || navigable.page !== page) continue
    at = targetAt(navigable, step.matrix, at)
  }
  // A frame the path doesn't reach is entered from the page
  return delivered(at.navigable === target ? at : targetAt(target, frame.matrix, onPage))
}

/**
 * Where a frame's keys go: the outermost context of its site reached through its own parents, since a key names its
 * frame with no path. Firefox gives a key to the focused element of that context's process, which reaches the frame,
 * and frames that share the context then share one set of held keys.
 */
const keyContext = (frame: NavigableEntry): NavigableEntry => {
  let at = frame
  while (at.parent !== undefined && siteOfContext(at) === siteOfContext(at.parent)) at = at.parent
  return at
}

/** Whether a context holds, at any depth, a frame of another site than its parent's. */
const crossesSite = (navigable: NavigableEntry): boolean =>
  [...navigable.children].some((child) => siteOfContext(child) !== siteOfContext(navigable) || crossesSite(child))

/** The elements that hold a frame. */
const frameElements = new Set(["iframe", "frame", "object", "embed"])

/** The frame the focused element of a document holds, where it holds one. */
const focusedFrame = Effect.fnUntraced(function*(state: State, document: DocumentEntry) {
  const focused = yield* focusedElement(state, document.id, { _tag: "Isolated", name: "__strider_utility__" })
  if (Option.isNone(focused) || !frameElements.has(focused.value.localName)) return undefined
  const frame = yield* contentFrame(state, focused.value.node)
  return Option.isNone(frame) ? undefined : state.navigablesById.get(frame.value)
})

/**
 * Where the keys go that name no frame. Firefox gives a key to the focused element of the named context's process, and
 * a frame of another site is in another one, so a page holding such a frame (`crossesSite`) has its focus followed
 * down, until a context that holds none, or whose focused element holds no frame. If the page is gone, the deadline
 * expires, or the connection is lost, the search fails at once. A navigation between a lookup's calls makes Firefox
 * refuse the next one, with any of several errors, so what decides is whether anything has gone since the lookup began:
 * if a document, frame, or realm of the page has, the search starts again from the page. Otherwise it fails with the
 * lookup's error, and no key is sent. It also starts again if the context it found has been removed by the time it
 * ends, as nothing has been sent. A page with no cross-site frame costs no call.
 */
const focusedContext = Effect.fnUntraced(function*(state: State, page: NavigableEntry) {
  let at = page
  while (true) {
    while (crossesSite(at) && at.document !== undefined) {
      const document: DocumentEntry = at.document
      const losses = page.losses
      const next: NavigableEntry | "again" | undefined = yield* focusedFrame(state, document).pipe(
        // A frame can go before its sandbox is made, which is the same as its going later
        reportingGone(state, page, at === page, document.id),
        Effect.catch((error) => {
          const { reason } = error
          if (
            page.removed || (reason._tag === "Gone" && reason.target._tag === "Page") ||
            (reason._tag === "Protocol" &&
              (reason.error.reason._tag === "NoReply" || reason.error.reason._tag === "SessionEnded"))
          ) return Effect.fail(error)
          return page.losses !== losses ? Effect.succeed("again" as const) : Effect.fail(error)
        })
      )
      if (next === undefined) break
      at = next === "again" ? page : next
    }
    const found = keyContext(at)
    if (!found.removed || found === page) return found
    at = page
  }
})

/** How many cross-document navigations each context of a page's tree has started. */
const startsIn = (page: NavigableEntry) => {
  const starts = new Map<NavigableEntry, number>()
  const walk = (navigable: NavigableEntry) => {
    starts.set(navigable, navigable.crossDocumentStarts)
    navigable.children.forEach(walk)
  }
  walk(page)
  return starts
}

/** The origin of a context's document; one at `about:` has its parent's, as `about:blank` and `srcdoc` do. */
const originOf = (navigable: NavigableEntry): string | undefined => {
  const url = navigable.document?.url
  if (url === undefined || url.startsWith("about:")) {
    return navigable.parent === undefined ? undefined : originOf(navigable.parent)
  }
  return URL.parse(url)?.origin
}

/**
 * Whether a context holds, at any depth, a frame whose origin isn't its parent's: where the search for the frame
 * under a point looks further. Input goes to the outermost context of the frame's site (`delivered`), and origin is
 * narrower than site, so this also holds for a frame of the same site and another origin, which costs a call. Only the
 * pointer's moves between frames go by origin (`ownOrigin`). Whether a frame needs its plane read is by site
 * (`crossesSite`), as a plane that isn't needed may be one that can't be read.
 */
const crossesOrigin = (navigable: NavigableEntry): boolean =>
  [...navigable.children].some((child) => originOf(child) !== originOf(navigable) || crossesOrigin(child))

/**
 * The frame element at a point, through open shadow roots: its window, the element, whether it is only moved, and its
 * content box: left, top, width and height.
 */
const hitFrame = `(x, y) => {
  let element = document.elementFromPoint(x, y)
  while (element !== null && element.shadowRoot !== null) {
    const inner = element.shadowRoot.elementFromPoint(x, y)
    if (inner === null || inner === element) break
    element = inner
  }
  if (element === null || (element.localName !== "iframe" && element.localName !== "frame") || element.contentWindow === null) return null
  const rect = element.getBoundingClientRect()
  const style = getComputedStyle(element)
  const left = rect.left + element.clientLeft + parseFloat(style.paddingLeft)
  const top = rect.top + element.clientTop + parseFloat(style.paddingTop)
  const width = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  const height = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
  // Whether nothing scales, turns, or zooms the element, so its content box's origin alone places its frame
  let moved = Math.abs(rect.width - element.offsetWidth) <= 1 && Math.abs(rect.height - element.offsetHeight) <= 1 &&
    (element.currentCSSZoom ?? 1) === 1
  for (let each = element; moved && each !== null; each = each.assignedSlot ?? each.parentElement ?? each.getRootNode().host ?? null) {
    const css = getComputedStyle(each)
    moved = (css.transform === "none" || css.transform.startsWith("matrix(1, 0, 0, 1, ")) && css.rotate === "none" &&
      css.scale === "none" && css.translate.split(" ").length <= 2 && css.offsetPath === "none"
  }
  return [element.contentWindow, element, moved, left, top, width, height]
}`

/**
 * Where a page's held input went, while the context it went to is still there. A context destroyed while it holds
 * the pointer ends the capture, and the input after goes by its point again.
 */
const captured = (
  state: State,
  capture: Map<L1Target.NavigableId, PointerTarget>,
  page: L1Target.NavigableId
): PointerTarget | undefined => {
  const held = capture.get(page)
  if (held === undefined) return undefined
  if (!held.navigable.removed && state.navigablesById.get(held.navigable.id) === held.navigable) return held
  capture.delete(page)
  return undefined
}

/** A context and those above it, up to its page's. */
const contextsAbove = (navigable: NavigableEntry): ReadonlyArray<NavigableEntry> => {
  const chain: Array<NavigableEntry> = []
  for (let each: NavigableEntry | undefined = navigable; each !== undefined; each = each.parent) chain.push(each)
  return chain
}

/**
 * Whether a frame's document has another origin than its parent's, which the pointer's moves between frames treat as
 * a document of its own, though Firefox divides input by site.
 */
const ownOrigin = (navigable: NavigableEntry): boolean =>
  navigable.parent !== undefined && originOf(navigable) !== originOf(navigable.parent)

/** The width of a context's viewport, as Firefox bounds a point sent to it, or `undefined` where it can't be read. */
const viewportWidth = (state: State, navigable: NavigableEntry) =>
  Kit.protocol(state.send(Script.callFunction({
    functionDeclaration: "() => innerWidth",
    target: { context: navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
    arguments: [],
    awaitPromise: false,
    resultOwnership: "none"
  }))).pipe(
    Effect.map((reply) =>
      reply.type === "success" && reply.result.type === "number" && typeof reply.result.value === "number"
        ? reply.result.value
        : undefined
    ),
    Effect.catch(() => Effect.succeed(undefined))
  )

/** A source of actions as it is built, its actions added in order. */
type Building =
  | {
    readonly navigable: NavigableEntry
    readonly type: "pointer"
    readonly id: "strider-mouse" | "strider-touch"
    readonly parameters: Input.PointerParameters
    readonly actions: Array<Input.PointerSourceAction>
  }
  | {
    readonly navigable: NavigableEntry
    readonly type: "wheel"
    readonly id: "strider-wheel"
    readonly actions: Array<Input.WheelSourceAction>
  }
  | {
    readonly navigable: NavigableEntry
    readonly type: "key"
    readonly id: "strider-keyboard"
    readonly actions: Array<Input.KeySourceAction>
  }

/**
 * What a context was last left with of a key, and the key value, which for a modifier says the side. `unknown` where
 * the command that pressed or released it failed or was interrupted, so it may be down or up. The value may be typed
 * text, as of a password, so it stays redacted.
 */
export interface KeyState {
  readonly value: Redacted.Redacted<string>
  readonly state: "down" | "up" | "unknown"
}

/**
 * The keys a context is recorded with: a modifier by its name, whichever side, and any other key by its redacted
 * value, which `slotOf` finds by what it holds.
 */
export type ContextKeys = Map<Keyboard.Modifier | Redacted.Redacted<string>, KeyState>

const modifierNames: ReadonlyArray<Keyboard.Modifier> = ["Alt", "Control", "Meta", "Shift"]

/** The modifier each WebDriver key value names, on either side. */
const modifierValues = new Map(
  modifierNames.flatMap((name) => ["Left", "Right"].map((side) => [keyValue(name, `${name}${side}`), name] as const))
)

const flagged = (flags: Adapter.Modifiers, name: Keyboard.Modifier): boolean =>
  flags[name.toLowerCase() as keyof Adapter.Modifiers]

/** Where a context's record holds a key. */
const slotOf = (held: ContextKeys, value: Redacted.Redacted<string>) => {
  const text = Redacted.value(value)
  const modifier = modifierValues.get(text)
  if (modifier !== undefined) return modifier
  for (const slot of held.keys()) {
    if (typeof slot !== "string" && Redacted.value(slot) === text) return slot
  }
  return value
}

/**
 * The actions with each key released before it is first pressed, where the context's record of it is in doubt: it may
 * still be down, and pressing it again would arrive as a repeat. Actions that release it first are left as they are.
 */
const releasingDoubted = (
  held: ContextKeys | undefined,
  actions: ReadonlyArray<Input.KeySourceAction>
): Array<Input.KeySourceAction> => {
  const seen = new Set<string>()
  return actions.flatMap((action): Array<Input.KeySourceAction> => {
    if (held === undefined || action.type === "pause") return [action]
    const text = Redacted.value(action.value)
    if (seen.has(text)) return [action]
    seen.add(text)
    const kept = action.type === "keyDown" ? held.get(slotOf(held, action.value)) : undefined
    return kept?.state === "unknown" ? [{ type: "keyUp", value: kept.value }, action] : [action]
  })
}

/**
 * Sends one source's actions to a context, keeping the record of the keys that context holds: Firefox keeps them by
 * the context a command names. A modifier stays recorded once it is up, for its side; any other key leaves the record.
 */
const perform = (state: State, to: NavigableEntry, source: Input.SourceActions) =>
  Effect.suspend(() => {
    const action = source.type === "key"
      ? { ...source, actions: releasingDoubted(state.keysIn.get(to.page.id)?.get(to.bidi), source.actions) }
      : source
    const command = state.send(Input.performActions({ context: to.bidi, actions: [action] }))
    const changes = action.type !== "key" ?
      [] :
      action.actions.flatMap((each) =>
        each.type === "pause" ? [] : [{ value: each.value, down: each.type === "keyDown" }]
      )
    if (changes.length === 0) return command
    const contexts = state.keysIn.get(to.page.id) ?? new Map<string, ContextKeys>()
    state.keysIn.set(to.page.id, contexts)
    const held: ContextKeys = contexts.get(to.bidi) ?? new Map()
    contexts.set(to.bidi, held)
    for (const { value } of changes) held.set(slotOf(held, value), { value, state: "unknown" })
    return Effect.tap(command, () =>
      Effect.sync(() => {
        for (const { down, value } of changes) {
          const slot = slotOf(held, value)
          if (!down && typeof slot !== "string") held.delete(slot)
          else held.set(slot, { value, state: down ? "down" : "up" })
        }
      }))
  })

/**
 * The key actions that make a context's modifiers those of an event's flags, leaving out the event's own key where it
 * is a modifier. A modifier that may be down is released before it is pressed, which Firefox ignores where it isn't.
 * One that is pressed takes the side another context of the page holds, else the side one may hold, else the side this
 * one had, else the left.
 */
const matching = (state: State, to: NavigableEntry, event: Adapter.InputEvent): Array<Input.KeySourceAction> => {
  if (event._tag === "InsertText") return []
  const own = event._tag === "Key" ? Keys.modifierOf(event.key) : undefined
  return modifierNames.flatMap((name): Array<Input.KeySourceAction> => {
    if (name === own) return []
    const contexts = state.keysIn.get(to.page.id)
    const held = contexts?.get(to.bidi)?.get(name)
    const current = held?.state ?? "up"
    const wanted = flagged(event.modifiers, name)
    if (wanted ? current === "down" : current === "up") return []
    const up: Array<Input.KeySourceAction> = current === "unknown" || !wanted
      ? [{ type: "keyUp", value: held!.value }]
      : []
    if (!wanted) return up
    let elsewhere: KeyState | undefined
    for (const [context, keys] of contexts ?? []) {
      const other = keys.get(name)
      if (other === undefined || other.state === "up" || !state.navigables.has(context)) continue
      if (elsewhere?.state !== "down") elsewhere = other
    }
    const value = elsewhere?.value ?? held?.value ?? Redacted.make(keyValue(name, `${name}Left`))
    return [...up, { type: "keyDown", value }]
  })
}

/** The keys other than modifiers that the events leave released, as their key values. */
const releasedKeys = (events: ReadonlyArray<Adapter.InputEvent>): ReadonlySet<string> => {
  const released = new Set<string>()
  for (const event of events) {
    if (event._tag !== "Key") continue
    const value = keyValue(event.key, event.code)
    if (event.type === "up") released.add(value)
    else released.delete(value)
  }
  return released
}

/**
 * Releases, in every context of a page that may still have it, each modifier the input's last event no longer holds,
 * so releasing the page's hold releases it in its frames too, and each other key the input released, which is down
 * where it was pressed, wherever the focus is now. A context that refuses keeps its record as unknown: the next input
 * to it releases such a modifier it doesn't hold, and releases such a key before pressing it.
 */
const releaseUnheld = Effect.fnUntraced(function*(
  state: State,
  page: NavigableEntry,
  flags: Adapter.Modifiers,
  released: ReadonlySet<string>
) {
  for (const [bidi, held] of state.keysIn.get(page.id) ?? []) {
    const actions = Array.from(held).flatMap(([slot, { state, value }]): Array<Input.KeySourceAction> => {
      const kept = typeof slot === "string" ? flagged(flags, slot) : !released.has(Redacted.value(value))
      return state === "up" || kept ? [] : [{ type: "keyUp", value }]
    })
    const context = actions.length === 0 ? undefined : state.navigables.get(bidi)
    if (context === undefined) continue
    yield* perform(state, context, { type: "key", id: "strider-keyboard", actions }).pipe(
      Effect.catch((error) =>
        error.reason._tag === "Rejected"
          ? Effect.void
          : Effect.andThen(stillOpen(state, page), Effect.fail(Kit.protocolError(error)))
      )
    )
  }
})

export const dispatchInput = Effect.fnUntraced(
  function*(
    state: State,
    id: L1Target.NavigableId,
    events: ReadonlyArray<Adapter.InputEvent>,
    frame?: Adapter.InputFrame,
    lands?: ReadonlyArray<L1Target.NavigableId>
  ) {
    // Input that names neither a frame nor where its points land, as the page's devices send it; a locator names
    // both, having checked what its points hit
    const frameless = frame === undefined && lands === undefined
    // Whatever fails before the actions are written sent nothing
    const navigable = yield* navigableById(state, id).pipe(Effect.mapError(Adapter.unsent))
    const media = events.find((event) => event._tag === "Key" && Keys.mediaKeys.has(event.code))
    if (media?._tag === "Key") {
      return yield* Effect.fail(Adapter.unsent(
        Kit.unsupported("input.mediaKeys", `WebDriver has no key for ${media.code}`)
      ))
    }
    // Firefox doesn't deliver page coordinates into a cross-site frame, so pointer input aimed inside a frame goes to
    // the outermost context of the frame's site (`delivered`), at the point mapped into it
    const named = namedTarget(state, navigable.page, frame)
    // Keys that name no frame go where the focus is, looked up before anything is sent. Input that only releases keys
    // needs no lookup: each is released where it is down (`releaseUnheld`)
    const lookingUp = frame === undefined && events.some((event) => event._tag === "Key" && event.type === "down")
    // A lookup takes time, so the input starts with it, as does the watch for a navigation (`navigatedAway`)
    const startsAtLookup = lookingUp && crossesSite(navigable.page) ? startsIn(navigable.page) : undefined
    const keysTo = frame !== undefined
      ? keyContext(state.navigablesById.get(frame.frame) ?? navigable.page)
      : lookingUp
      ? yield* focusedContext(state, navigable.page).pipe(Effect.mapError(Adapter.unsent))
      : navigable.page
    let sent = named
    let aimed: { readonly x: number; readonly y: number; readonly sent: PointerTarget } | undefined
    // Pointer input that names no frame goes to the context under each event's point, once for consecutive events
    // at one point; from a press until every button is up, or from a touch's start until its end, it goes where the
    // press or the start went
    const aim = Effect.fnUntraced(function*(
      x: number,
      y: number,
      capture?: Map<L1Target.NavigableId, PointerTarget>
    ) {
      if (!frameless) return named
      const held = capture === undefined ? undefined : captured(state, capture, navigable.page.id)
      if (held !== undefined) return held
      if (aimed === undefined || aimed.x !== x || aimed.y !== y) {
        // Every action is written after the loop, so a lookup fails with nothing sent
        aimed = {
          x,
          y,
          sent: yield* framelessContext(state, navigable.page, x, y).pipe(Effect.mapError(Adapter.unsent))
        }
      }
      return aimed.sent
    })
    // Firefox refuses a point outside the viewport of the context it is sent to. A pointer held in a context and
    // moved outside it stays at its last point there, and its release is sent there, so the context that got the
    // press gets the release
    const inside = (x: number, y: number) => {
      const at = Matrix.local(sent, x, y)
      return at.x >= 0 && at.y >= 0 && at.x < sent.width && at.y < sent.height
    }
    // Consecutive events of one kind to one context go in one source of actions, in order
    const sources: Array<Building> = []
    // The event each source starts with, whose modifiers its context is given before it is sent
    const startedBy = new Map<Building, Adapter.InputEvent>()
    let current: Adapter.InputEvent
    const add = (source: Building) => {
      sources.push(source)
      startedBy.set(source, current)
    }
    const pointer = (id: "strider-mouse" | "strider-touch", to: NavigableEntry = sent.navigable, apart = false) => {
      const last = sources.at(-1)
      if (!apart && last?.type === "pointer" && last.id === id && last.navigable === to) return last.actions
      const actions: Array<Input.PointerSourceAction> = []
      add({
        navigable: to,
        type: "pointer",
        id,
        parameters: { pointerType: id === "strider-mouse" ? "mouse" : "touch" },
        actions
      })
      return actions
    }
    const wheel = () => {
      const last = sources.at(-1)
      if (last?.type === "wheel" && last.navigable === sent.navigable) return last.actions
      const actions: Array<Input.WheelSourceAction> = []
      add({ navigable: sent.navigable, type: "wheel", id: "strider-wheel", actions })
      return actions
    }
    const key = () => {
      const last = sources.at(-1)
      if (last?.type === "key") return last.actions
      const actions: Array<Input.KeySourceAction> = []
      add({ navigable: keysTo, type: "key", id: "strider-keyboard", actions })
      return actions
    }
    // Firefox delivers a move sent to a frame of another origin to that frame's document alone, and one sent to the
    // context above it to that context's documents alone, so neither hears of the pointer crossing the frame's edge.
    // As a page's mouse input moves on to another context, each frame of another origin the pointer leaves first
    // gets a move to its viewport's right edge, a point Firefox accepts and nothing in the frame covers, which fires
    // its leave, innermost first; then each context above a frame of another origin it enters gets the move at its
    // own point, outermost first, which moves its hover onto the frame's element. The page's own context is never
    // left. The contexts above a frame its caller names come from the frame's path, as those above a frame the hit
    // test found come from the test.
    // The context the pointer was last sent to, while it is live; the one the input names otherwise
    const pointerContext = (): NavigableEntry => {
      const last = state.pointerIn.get(navigable.page.id)
      return last === undefined || last.removed || state.navigablesById.get(last.id) !== last ? named.navigable : last
    }
    const crossFrames = Effect.fnUntraced(function*(x: number, y: number) {
      const last = state.pointerIn.get(navigable.page.id)
      state.pointerIn.set(navigable.page.id, sent.navigable)
      const from = last === undefined || last.removed || state.navigablesById.get(last.id) !== last
        ? []
        : contextsAbove(last)
      if (from[0] === sent.navigable) return
      const to = contextsAbove(sent.navigable)
      for (const left of from) {
        if (to.includes(left)) break
        if (!ownOrigin(left)) continue
        // Every action is written after the loop, so a failed read sends nothing
        const width = yield* viewportWidth(state, left)
        if (width !== undefined) pointer("strider-mouse", left).push({ type: "pointerMove", x: width, y: 0 })
      }
      const entered: Array<PointerTarget> = []
      for (let at = sent; at.above !== undefined; at = at.above) {
        if (from.includes(at.navigable)) break
        if (ownOrigin(at.navigable)) entered.push(at.above)
      }
      for (const context of entered.reverse()) {
        const above = delivered(context)
        pointer("strider-mouse", above.navigable).push({ type: "pointerMove", ...Matrix.local(above, x, y) })
      }
    })
    for (const event of events) {
      current = event
      switch (event._tag) {
        case "Mouse": {
          const button = buttons[event.button] ?? 0
          // A release in place goes, with no move, to the context that has the pointer. Firefox checks only a move
          // against the viewport, so it takes this wherever the pointer is. It ignores the release of a button that
          // isn't down, so a refused gesture needs no account of where it stopped
          if (event.inPlace) {
            const to = captured(state, state.mouseCapture, navigable.page.id)?.navigable ?? pointerContext()
            if (event.buttons === 0) state.mouseCapture.delete(navigable.page.id)
            pointer("strider-mouse", to).push({ type: "pointerUp", button })
            break
          }
          sent = yield* aim(event.x, event.y, state.mouseCapture)
          if (frameless) {
            if (event.buttons === 0) state.mouseCapture.delete(navigable.page.id)
            else state.mouseCapture.set(navigable.page.id, sent)
          }
          yield* crossFrames(event.x, event.y)
          const actions = pointer("strider-mouse")
          if (inside(event.x, event.y)) actions.push({ type: "pointerMove", ...Matrix.local(sent, event.x, event.y) })
          if (event.type !== "move") actions.push({ type: event.type === "down" ? "pointerDown" : "pointerUp", button })
          break
        }
        case "Wheel":
          // A wheel goes to what is under its point, a button held or not
          sent = yield* aim(event.x, event.y)
          const at = Matrix.local(sent, event.x, event.y)
          wheel().push({
            type: "scroll",
            x: Math.round(at.x),
            y: Math.round(at.y),
            deltaX: Math.round(event.deltaX),
            deltaY: Math.round(event.deltaY)
          })
          break
        case "Key":
          // WebDriver BiDi sends a key as its value alone: it has no AltGr or dead key, and the character a
          // layout's strokes type is sent as itself
          if (event.key === "AltGraph" || event.key === "Dead") break
          key().push({
            type: event.type === "down" ? "keyDown" : "keyUp",
            value: Redacted.make(keyValue(event.key, event.code))
          })
          break
        case "InsertText":
          // WebDriver BiDi has no command to insert text: L1 inserts it through the engine (`textInsertion`)
          return yield* Effect.die(new Error("WebDriver BiDi inserts text through the engine, never as input"))
        case "Touch": {
          const first = event.points[0]
          sent = first === undefined
            ? captured(state, state.touchCapture, navigable.page.id) ?? named
            : yield* aim(first.x, first.y, state.touchCapture)
          if (frameless) {
            if (event.type === "end" || event.type === "cancel") state.touchCapture.delete(navigable.page.id)
            else state.touchCapture.set(navigable.page.id, sent)
          }
          const last = sources.at(-1)
          // The touch's end goes in a command of its own, sent once the touch down is answered. Firefox answers one
          // once the page has handled what it sent, so that answer says the touch landed, whatever becomes of the
          // page after. The two aren't written together: Firefox on Linux holds the second of two consecutive
          // answers for about 40 ms
          const ends = (event.type === "end" || event.type === "cancel") && last?.type === "pointer" &&
            last.actions.some((each) => each.type === "pointerDown")
          const actions = pointer("strider-touch", sent.navigable, ends)
          for (const point of event.points) {
            if ((event.type === "move" || event.type === "start") && inside(point.x, point.y)) {
              actions.push({ type: "pointerMove", ...Matrix.local(sent, point.x, point.y) })
            }
            if (event.type === "start") actions.push({ type: "pointerDown", button: 0 })
            if (event.type === "end" || event.type === "cancel") actions.push({ type: "pointerUp", button: 0 })
          }
          break
        }
      }
    }
    // Firefox runs a source's actions until the frame it names is discarded, then rejects the whole command with
    // `no such frame`, even when every action had run, as when a click's handler removes its frame. A frame removed
    // once the input started is input that ran until the frame went: what came after has nowhere to land, so a
    // later source for it is skipped, and the buttons and keys the source releases are released on the page. A
    // frame removed before the input started, or one whose context wasn't seen to end, keeps the rejection; a page
    // closing meanwhile ends it
    const removedBefore = new Set(sources.map((source) => source.navigable).filter((each) => each.removed))
    // Firefox also rejects a command whose input navigates the document it is going to, or one above it, with an
    // error that says neither. What tells such a rejection from another is a cross-document navigation started,
    // since the input began, in the context the input went to or in one above it, and not known to have left the
    // document in place, as a download does
    const startsBefore = new Map(
      sources.flatMap((source) => contextsAbove(source.navigable)).map((each) => [
        each,
        startsAtLookup === undefined ? each.crossDocumentStarts : startsAtLookup.get(each) ?? 0
      ])
    )
    const navigatedAway = (error: Protocol.ProtocolError, to: NavigableEntry) =>
      error.reason._tag === "Rejected" && error.reason.reason === "Unrecognized" &&
      contextsAbove(to).some((each) => {
        for (let start = startsBefore.get(each)! + 1; start <= each.crossDocumentStarts; start++) {
          if (!each.keptStarts.has(start)) return true
        }
        return false
      })
    // Set once a navigation cuts the input short: no more pointer or wheel input is sent, only what releases it,
    // and the keys
    let cut = false
    let presses = 0
    // The context each button went down in, which is the one that holds it
    const pressedIn = new Map<number, NavigableEntry>()
    // Sends one action that a cut-short gesture still owes. Firefox keeps what is held by the context a command
    // names, so this goes to the context that took the input; one that is gone took what it held with it. Firefox
    // marks a button or key down or up before it dispatches the event, so a navigation's rejection leaves it so
    const settle = Effect.fnUntraced(function*(to: NavigableEntry, source: Building) {
      if (to.removed) return
      const { navigable: _, ...action } = source
      yield* perform(state, to, action).pipe(
        Effect.catch((error) => {
          if (navigatedAway(error, to)) return Effect.void
          if (error.reason._tag === "Rejected" && error.reason.reason === "NoSuchFrame") {
            if (to === navigable.page) return Effect.fail(pageGone(state, navigable.page))
            if (to.removed) return Effect.void
          }
          // A page that is closing, or gone, explains any other failure too
          return Effect.andThen(stillOpen(state, navigable.page), Effect.fail(Kit.protocolError(error)))
        })
      )
    })
    // Gives a source's context the modifiers its first event carries, sending nothing where it has them
    const giveModifiers = Effect.fnUntraced(function*(source: Building) {
      const to = source.navigable
      const actions = matching(state, to, startedBy.get(source)!)
      if (actions.length > 0) yield* settle(to, { navigable: to, type: "key", id: "strider-keyboard", actions })
    })
    // What a source that wasn't sent, or wasn't run to its end, still owes
    const settleSource = Effect.fnUntraced(function*(source: Building, failed: boolean) {
      if (source.type === "pointer") {
        const released = new Set<number>()
        for (const action of source.actions) {
          if (action.type !== "pointerUp" || released.has(action.button)) continue
          released.add(action.button)
          const to = pressedIn.get(action.button) ?? source.navigable
          yield* settle(to, { ...source, navigable: to, actions: [action] })
        }
      } else if (source.type === "key") {
        // A key source that wasn't sent goes whole, so a modifier the gesture lifted is pressed again; one that was
        // cut short isn't sent again, only released
        for (const action of source.actions) {
          if (failed && action.type !== "keyUp") continue
          yield* settle(source.navigable, { ...source, actions: [action] })
        }
      }
    })
    // Set once the gesture has landed: its touch down, or all of its pointer input, was answered
    let landed = false
    const lastPointer = sources.findLast((source) => source.type === "pointer" && source.actions.length > 0)
    // The context that is owed a touch up, from just before its touch down is sent until the touch up is answered
    let touched: NavigableEntry | undefined
    // Writes the touch up a gesture that failed or was interrupted still owes, so no touch stays down for the next.
    // Its answer isn't waited for, since the page may be blocked. Firefox runs it after what the context was sent
    // before, and ignores it where nothing is down
    const liftTouch = Effect.suspend(() => {
      const to = touched
      if (to === undefined || to.removed) return Effect.void
      return Effect.flatMap(Effect.scope, (scope) =>
        state.root().start(
          Input.performActions({
            context: to.bidi,
            actions: [{
              type: "pointer",
              id: "strider-touch",
              parameters: { pointerType: "touch" },
              actions: [{ type: "pointerUp", button: 0 }]
            }]
          }),
          scope
        )).pipe(Effect.scoped, Effect.ignore)
    })
    const sendSources = Effect.gen(function*() {
      for (const source of sources) {
        const { navigable: to, ...action } = source
        if (action.actions.length === 0) continue
        // Once cut short, only the keys are still sent
        if (!to.removed && (!cut || source.type === "key")) yield* giveModifiers(source)
        if (cut) {
          yield* settleSource(source, false)
          continue
        }
        if (to.removed && !removedBefore.has(to)) {
          yield* ranUntilRemoved(state, source)
          continue
        }
        if (source.type === "pointer") {
          for (const each of source.actions) {
            if (each.type !== "pointerDown") continue
            presses++
            pressedIn.set(each.button, to)
          }
        }
        const touches = source.type === "pointer" && source.id === "strider-touch"
        if (touches && source.actions.some((each) => each.type === "pointerDown")) touched = to
        const outcome = yield* perform(state, to, action).pipe(
          Effect.as("answered" as const),
          Effect.catch((error) => {
            if (
              error.reason._tag === "Rejected" && error.reason.reason === "NoSuchFrame" && to.removed &&
              to.parent !== undefined && !removedBefore.has(to)
            ) return Effect.as(ranUntilRemoved(state, source), "removed" as const)
            // Keys sent to the frame the focus was found in went with it where the refusal is one its removal explains,
            // as when a navigation pending before the lookup removes it
            if (
              frame === undefined && source.type === "key" && error.reason._tag === "Rejected" &&
              error.reason.reason === "Unrecognized" && to.removed && to.parent !== undefined && !removedBefore.has(to)
            ) return Effect.as(ranUntilRemoved(state, source), "removed" as const)
            // Firefox refuses actions for a page that closed before it took them, as a press whose handler closes
            // the page leaves its release: that is the page gone, for its reason
            if (
              error.reason._tag === "Rejected" && error.reason.reason === "NoSuchFrame" &&
              to.bidi === navigable.page.bidi
            ) return Effect.fail(pageGone(state, navigable.page))
            return navigatedAway(error, to)
              ? Effect.succeed("navigated" as const)
              : Effect.fail(Kit.protocolError(error))
          })
        )
        if (outcome === "answered" && touches && source.actions.some((each) => each.type === "pointerUp")) {
          touched = undefined
        }
        if (
          outcome === "answered" && source.type === "pointer" &&
          (source.id === "strider-touch"
            ? source.actions.some((each) => each.type === "pointerDown")
            : source === lastPointer)
        ) landed = true
        if (outcome !== "navigated") continue
        yield* stillOpen(state, navigable.page)
        cut = true
        yield* settleSource(source, true)
      }
      // A page that closed during the releases of input cut short took it with it, whatever they answered
      if (cut) yield* stillOpen(state, navigable.page)
      const last = events.at(-1)
      if (last !== undefined && last._tag !== "InsertText") {
        yield* releaseUnheld(state, navigable.page, last.modifiers, releasedKeys(events))
      }
      if (cut) return { presses }
    })
    // Once the gesture has landed, the page's end completes it, whichever step meets that end: what is left to send,
    // such as a touch's end or a modifier's release, has nowhere to go. A lost connection or model says nothing of
    // the page, so it fails the gesture, landed or not, as the page gone for that reason
    return yield* sendSources.pipe(
      Effect.onError(() => liftTouch),
      Effect.catch(Effect.fnUntraced(function*(error) {
        // A command can fail with the session's end before the model has removed the page
        const lost = error.reason._tag === "Protocol" && Kit.isLost(error.reason.error)
          ? error.reason.error
          : undefined
        if (!landed && lost === undefined) return yield* Effect.fail(error)
        const reason = error.reason._tag === "Gone"
          ? error.reason.reason
          : lost === undefined
          ? yield* certainEnd(state, navigable.page)
          : state.endedPages.get(navigable.page.id) ?? Kit.sessionEndReason(state, lost)
        if (reason === undefined) return yield* Effect.fail(error)
        // With nothing landed, only a lost connection gets here, and one to a browser known to have closed or exited
        // fails for that reason
        if (!landed || !Kit.isPageGone(reason)) {
          return yield* Effect.fail(Kit.gone({ _tag: "Page", id: navigable.page.id }, reason))
        }
      }))
    )
  }
)

/** Fails where the page is gone or certain to close. A close that its page can still refuse isn't certain. */
const stillOpen = (state: State, page: NavigableEntry) =>
  Effect.flatMap(
    certainEnd(state, page),
    (certain) => page.removed || certain !== undefined ? Effect.fail(pageGone(state, page)) : Effect.void
  )

/** A page that closed under its input, as gone: for the reason it ended or is closing, and by script where none is known. */
const pageGone = (state: State, page: NavigableEntry) =>
  Kit.gone(
    { _tag: "Page", id: page.id },
    state.endedPages.get(page.id) ?? closingReason(state, page) ?? new L1Target.PageClosed({ by: "script" })
  )

/**
 * Settles a source whose frame was removed while its input ran, as input delivered until then. A page that is gone, or
 * certain to close, ends it with the page's reason. Otherwise the buttons and keys the source releases are released on
 * the page, where the pointer is. Firefox 158.0 keeps what is held by the context a command names, not by page, so a
 * discarded frame takes its buttons and keys with it, and this release of what the page doesn't hold dispatches
 * nothing.
 */
const ranUntilRemoved = Effect.fnUntraced(function*(
  state: State,
  source: Building
) {
  const page = source.navigable.page
  yield* stillOpen(state, page)
  if (source.type === "wheel") return
  const releases = source.type === "pointer"
    ? new Set(source.actions.flatMap((action) => action.type === "pointerUp" ? [action.button] : []))
    : new Map(
      source.actions.flatMap((action) =>
        action.type === "keyUp" ? [[Redacted.value(action.value), action.value] as const] : []
      )
    )
  if (releases.size === 0) return
  const actions = source.type === "pointer"
    ? {
      type: "pointer" as const,
      id: source.id,
      parameters: source.parameters,
      actions: Array.from((releases as Set<number>).values(), (button) => ({ type: "pointerUp" as const, button }))
    }
    : {
      type: "key" as const,
      id: source.id,
      actions: Array.from(
        (releases as Map<string, Redacted.Redacted<string>>).values(),
        (value) => ({ type: "keyUp" as const, value })
      )
    }
  yield* perform(state, page, actions).pipe(
    Effect.catch((error) =>
      error.reason._tag === "Rejected" && error.reason.reason === "NoSuchFrame"
        ? Effect.fail(pageGone(state, page))
        : Effect.andThen(stillOpen(state, page), Effect.fail(Kit.protocolError(error)))
    )
  )
})

export const setInputFiles = Effect.fnUntraced(
  function*(state: State, node: Adapter.NodeBinding, files: ReadonlyArray<string>) {
    const document = yield* documentOf(state, node.document)
    const { page } = document.navigable
    yield* state.send(Input.setFiles({
      context: document.navigable.bidi,
      element: { sharedId: node.binding as Script.SharedId },
      files: [...files]
    })).pipe(
      Effect.mapError(setFilesError(files)),
      reportingGone(state, page, document.navigable === page, node.document)
    )
  }
)

/**
 * Split Firefox's "Failed to add file <path> (<exception>)" message into the refused path and the trailing exception
 * text, so platform error codes are matched only against the exception and never against the filename.
 */
const splitSetFilesError = (
  description: string,
  files: ReadonlyArray<string>
): { readonly path: string | undefined; readonly detail: string } => {
  const match = /^Failed to add file (.+) (\(\[Exception.*)$/s.exec(description)
  if (match?.[1] !== undefined && match[2] !== undefined) {
    return { path: match[1], detail: match[2] }
  }
  const path = files.reduce<string | undefined>(
    (best, file) =>
      description.startsWith(`Failed to add file ${file} (`) && (best === undefined || file.length > best.length)
        ? file
        : best,
    undefined
  )
  return path === undefined
    ? { path: undefined, detail: description }
    : { path, detail: description.slice(`Failed to add file ${path} `.length) }
}

/**
 * `input.setFiles`'s failure for the files it was given. Firefox builds each file from its path, and refuses one it
 * can't as an unsupported operation naming the path and the platform's error (Firefox 158.0): a folder, which it has
 * no branch for, and a path with no file, named as given. A refusal that names no path stays a protocol failure.
 */
export const setFilesError =
  (files: ReadonlyArray<string>) => (error: Protocol.ProtocolError): Adapter.AdapterError => {
    if (error.reason._tag !== "Unsupported") {
      return Kit.protocolError(error)
    }
    const { detail, path } = splitSetFilesError(error.reason.description ?? "", files)
    if (detail.includes("NS_ERROR_FILE_IS_DIRECTORY")) {
      return Kit.unsupported("upload.folders", "WebDriver BiDi's input.setFiles takes files only")
    }
    if (detail.includes("NS_ERROR_FILE_NOT_FOUND") && path !== undefined) {
      return new Adapter.AdapterError({
        reason: { _tag: "FileUnreadable", path, hint: "The browser found no file at that path" }
      })
    }
    return Kit.protocolError(error)
  }

/**
 * An iframe's window proxy names its browsing context, which is the frame. An `object` or `embed` may give no window,
 * so its frame is the child whose container the browser says is that element.
 */
export const contentFrame = Effect.fnUntraced(function*(state: State, node: Adapter.NodeBinding) {
  const document = yield* documentOf(state, node.document)
  const reply = yield* Kit.protocol(state.send(Script.callFunction({
    functionDeclaration: "(element) => element.contentWindow",
    target: { context: document.navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
    arguments: [{ sharedId: node.binding as Script.SharedId }],
    awaitPromise: false,
    resultOwnership: "none"
  }))).pipe(
    reportingGone(state, document.navigable.page, document.navigable === document.navigable.page, node.document)
  )
  const context = reply.type === "success" && reply.result.type === "window" ? reply.result.value.context : undefined
  if (context !== undefined) return Option.fromUndefinedOr(navigableOf(state, context)?.id)
  const named = yield* Kit.protocol(state.send(Script.callFunction({
    functionDeclaration: "(element) => element.localName",
    target: { context: document.navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
    arguments: [{ sharedId: node.binding as Script.SharedId }],
    awaitPromise: false,
    resultOwnership: "none"
  }))).pipe(
    reportingGone(state, document.navigable.page, document.navigable === document.navigable.page, node.document)
  )
  const holds = named.type === "success" && named.result.type === "string" &&
    (named.result.value === "object" || named.result.value === "embed")
  return holds ? yield* containedFrame(state, document, node) : Option.none<L1Target.NavigableId>()
})

/** The child of `document`'s navigable that `node` holds, by locating each child's container. */
const containedFrame = Effect.fnUntraced(function*(
  state: State,
  document: DocumentEntry,
  node: Adapter.NodeBinding
) {
  const parent = document.navigable
  for (const child of Array.from(parent.children)) {
    const located = yield* Kit.protocol(state.send(BrowsingContext.locateNodes({
      context: parent.bidi,
      locator: { type: "context", value: { context: child.bidi } }
    }))).pipe(
      Effect.map((reply) => reply.nodes[0]?.sharedId),
      // A child that has gone since holds nothing. The parent's going is answered the same way, so it is checked
      // before answering that no child is held
      Effect.catch((failure) =>
        failure.reason._tag === "Protocol" && failure.reason.error.reason._tag === "Rejected" &&
          failure.reason.error.reason.reason === "NoSuchFrame"
          ? Effect.succeed(undefined)
          : Effect.fail(failure)
      ),
      reportingGone(state, parent.page, parent === parent.page, node.document)
    )
    if (located === node.binding) return Option.some(child.id)
  }
  if (parent.removed || parent.document !== document) {
    return yield* Effect.fail(Kit.gone({ _tag: "Document", id: node.document }, new L1Target.DocumentReplaced({})))
  }
  return Option.none<L1Target.NavigableId>()
})

// The focused element of the document, or of the shadow root given, through open shadow roots. It takes the getters
// from the prototypes, since a page's named elements can shadow the properties.
const openFocus = "(within) => {" +
  "const get = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get;" +
  "const shadow = get(Element, 'shadowRoot');" +
  "const inShadow = get(ShadowRoot, 'activeElement');" +
  "let active = within === undefined ? get(Document, 'activeElement').call(document) : inShadow.call(within);" +
  "for (let root; active !== null && (root = shadow.call(active)) !== null && inShadow.call(root) !== null;)" +
  " active = inShadow.call(root);" +
  "return active }"

/**
 * The deepest focused element of a document. A page script can't see into a closed shadow root, but the browser
 * serializes an element with its shadow root whether it is open or closed, and the script continues in that root. A
 * root in which nothing is focused leaves the focus on its host.
 */
export const focusedElement = Effect.fnUntraced(function*(
  state: State,
  id: L1Target.DocumentId,
  world: Adapter.World
) {
  const realm = yield* Evaluation.realm(state, id, world).pipe(Effect.flatMap((realm) => realmOf(state, realm)))
  const { navigable } = yield* documentOf(state, id)
  const walk = Effect.gen(function*() {
    let root: Script.SharedId | undefined
    let focused: { readonly localName: string; readonly binding: string } | undefined
    while (true) {
      const reply = yield* sendInRealm(
        state,
        realm,
        Script.callFunction({
          functionDeclaration: openFocus,
          target: { realm: realm.bidi },
          awaitPromise: false,
          resultOwnership: "none",
          arguments: root === undefined ? [] : [{ sharedId: root }],
          serializationOptions: { maxDomDepth: 0 },
          userActivation: false
        })
      ).pipe(Effect.mapError(Kit.realmFailure(realm, closingOf(state, realm))))
      const node = reply.type === "success" && reply.result.type === "node" ? reply.result : undefined
      if (node?.sharedId === undefined || node.value?.localName === undefined) return focused
      focused = { localName: node.value.localName, binding: node.sharedId }
      const shadow = node.value.shadowRoot?.sharedId
      // An open root was walked by the script already
      if (shadow === undefined || shadow === root) return focused
      root = shadow
    }
  })
  const focused = yield* walk.pipe(reportingGone(state, navigable.page, navigable === navigable.page, id))
  return focused === undefined
    ? Option.none()
    : Option.some({ localName: focused.localName, node: { document: id, binding: focused.binding } })
})
