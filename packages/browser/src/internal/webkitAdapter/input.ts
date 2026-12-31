/**
 * Input, frames and file inputs on stock WebKit launched: its inspector has no Input domain, so Automation types and
 * points, and finds an iframe's frame, or an element, by what both its session and the inspector can read of it.
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import * as Automation from "../../webkit-automation-protocol/Automation.ts"
import * as Runtime from "../../webkit-stock-protocol/Runtime.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Gestures from "../input.ts"
import * as Keys from "../keys.ts"
import type * as WebKitAutomation from "../webkitAutomation.ts"
import { automationOf, pageHandleOf, processOfContext, resultOf, settleDialog } from "./automation.ts"
import { waitFrameDiscovery } from "./frameDiscovery.ts"
import {
  answered,
  closingReason,
  documentOf,
  type FrameEntry,
  goneLost,
  pageOf,
  reportingGone,
  type State,
  targetOf
} from "./state.ts"

// ── Input ─────────────────────────────────────────────────────────────────────────────────────────────────

const virtualKeys: Readonly<Record<string, Automation.VirtualKey>> = {
  Shift: "Shift",
  Control: "Control",
  Alt: "Alternate",
  Meta: "Meta",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Escape: "Escape",
  ArrowLeft: "LeftArrow",
  ArrowRight: "RightArrow",
  ArrowUp: "UpArrow",
  ArrowDown: "DownArrow",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Delete: "Delete",
  Insert: "Insert",
  ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`F${index + 1}`, `Function${index + 1}`]))
} as Readonly<Record<string, Automation.VirtualKey>>
// Automation's keys for the codes that tell a key apart from its key: the right-hand modifiers and the numeric
// keypad, which WebKitGTK types with Num Lock on
const virtualCodes = {
  ShiftRight: "ShiftRight",
  ControlRight: "ControlRight",
  AltRight: "AlternateRight",
  MetaRight: "MetaRight",
  ...Object.fromEntries(Array.from({ length: 10 }, (_, digit) => [`Numpad${digit}`, `NumberPad${digit}`])),
  NumpadMultiply: "NumberPadMultiply",
  NumpadAdd: "NumberPadAdd",
  NumpadSubtract: "NumberPadSubtract",
  NumpadDecimal: "NumberPadDecimal",
  NumpadDivide: "NumberPadDivide"
} as Readonly<Record<string, Automation.VirtualKey>>
// Each modifier's two keys, by code, as Automation names them
const sides: ReadonlyArray<
  readonly [
    flag: keyof Adapter.Modifiers,
    left: string,
    right: string,
    keys: readonly [Automation.VirtualKey, Automation.VirtualKey]
  ]
> = [
  ["shift", "ShiftLeft", "ShiftRight", ["Shift", "ShiftRight"]],
  ["control", "ControlLeft", "ControlRight", ["Control", "ControlRight"]],
  ["alt", "AltLeft", "AltRight", ["Alternate", "AlternateRight"]],
  ["meta", "MetaLeft", "MetaRight", ["Meta", "MetaRight"]]
]
/**
 * The modifiers held, as Automation's keys: each side of a modifier that is held, so a state names both while both
 * are, and the left where a flag is set with neither key held. A state naming one side only would release the other.
 */
const heldKeys = (modifiers: Adapter.Modifiers, held: ReadonlyMap<string, number>): Array<Automation.VirtualKey> =>
  sides.flatMap(([flag, left, right, [leftKey, rightKey]]) => {
    if (!modifiers[flag]) return []
    const both = [...(held.has(left) ? [leftKey] : []), ...(held.has(right) ? [rightKey] : [])]
    return both.length === 0 ? [leftKey] : both
  })
const modifierCodes = new Set(sides.flatMap(([, left, right]) => [left, right]))
/**
 * The modifier keys each page holds, by code, across sequences, as `keyboard.hold` leaves them: how many keydowns
 * of each code are still down, so a keyup of a key held twice, or pressed while held, keeps its side.
 */
const modifiersHeld = new WeakMap<object, Map<string, number>>()
const countModifier = (held: Map<string, number>, event: Adapter.InputEvent): void => {
  if (event._tag !== "Key" || !modifierCodes.has(event.code)) return
  const count = (held.get(event.code) ?? 0) + (event.type === "down" ? 1 : -1)
  if (count > 0) held.set(event.code, count)
  else held.delete(event.code)
}
const capitalized = (button: string) => (button.charAt(0).toUpperCase() + button.slice(1)) as Automation.MouseButton
const heldButton = (buttons: number): Automation.MouseButton | undefined =>
  buttons & 1
    ? "Left"
    : buttons & 2
    ? "Right"
    : buttons & 4
    ? "Middle"
    : buttons & 8
    ? "Back"
    : buttons & 16
    ? "Forward"
    : undefined
// Only sources WebKitGTK builds: touch isn't, and a touch source asserts (QUIRKS.md, Q214)
const source = (sourceType: "Mouse" | "Keyboard" | "Wheel", sourceId: string) =>
  ({ sourceId, sourceType }) as unknown as Automation.InputSource
/**
 * Input as Automation simulates it: each event a step of the input sources' states, trusted. Automation keeps a
 * source's state, its pointer's position, buttons and wheel total, by the source's id, across sequences and for the
 * whole browser process, so each page has a mouse and a wheel of its own. A wheel scrolls by the difference between
 * its states: each page's total so far (QUIRKS.md, Q223). A refused step isn't kept, so where it's known which events
 * ran, the wheels after them are taken back out of that total.
 *
 * The keyboard is one for all pages: Automation also keeps the pressed modifiers for the whole session, so with a
 * keyboard per page, one page's held Shift would reach another page's click.
 */
export const dispatchInputLaunched = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, events: ReadonlyArray<Adapter.InputEvent>) {
    // Whatever fails before the first sequence is written sent nothing
    const page = yield* pageOf(state, id).pipe(Effect.mapError(Adapter.unsent))
    // What Automation can't type is refused before anything is sent
    for (const event of events) {
      if (event._tag === "Touch") {
        return yield* Effect.fail(Adapter.unsent(
          Kit.unsupported("input.touch", "WebKitGTK builds its Automation without touch (QUIRKS.md, Q214)")
        ))
      }
      if (event._tag === "Key" && Keys.mediaKeys.has(event.code)) {
        return yield* Effect.fail(Adapter.unsent(
          Kit.unsupported("input.mediaKeys", `stock WebKit's Automation has no key for ${event.code}`)
        ))
      }
      if (event._tag === "Key" && event.code === "NumpadEnter") {
        return yield* Effect.fail(Adapter.unsent(
          Kit.unsupported("input.keyboardLayout", "stock WebKit's Automation has one Enter key, the main one")
        ))
      }
      if (event._tag === "Key" && virtualKeys[event.key] === undefined && [...event.key].length !== 1) {
        return yield* Effect.fail(Adapter.unsent(
          Kit.unsupported(
            "input.keyboardLayout",
            `stock WebKit's Automation types characters and named keys, not ${event.key}`
          )
        ))
      }
    }
    const handle = yield* pageHandleOf(state, page).pipe(Effect.mapError(Adapter.unsent))
    let held = modifiersHeld.get(page)
    if (held === undefined) modifiersHeld.set(page, held = new Map())
    // The counts as each step is built; the page's own take only the events that ran
    const down = new Map(held)
    // How many events ran: all of them, unless it's known which one Automation stopped at
    let ran = events.length
    const process = yield* processOfContext(state, page.context).pipe(Effect.mapError(Adapter.unsent))
    let wheel = state.wheelStates.get(page)
    if (wheel === undefined) state.wheelStates.set(page, wheel = { width: 0, height: 0 })
    const mouseId = `mouse ${page.id}`
    const wheelId = `wheel ${page.id}`
    // The events as one sequence: a sequence's end forgets a click, so a second click in another is never a
    // double click (QUIRKS.md, Q223)
    let steps: Array<ReadonlyArray<Record<string, unknown>>> = []
    const perform = (sent: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>) =>
      Automation.performInteractionSequence({
        handle,
        inputSources: [source("Keyboard", "keyboard"), source("Mouse", mouseId), source("Wheel", wheelId)],
        steps: sent.map((states) => ({ states: states as unknown as Array<Automation.InputSourceState> }))
      }).pipe(Protocol.on(process.automation))
    const outOfBounds = (error: Protocol.ProtocolError) =>
      error.reason._tag === "Rejected" && error.reason.description.includes("TargetOutOfBounds")
    // Automation refuses a mouse or wheel step outside the window, a release included, where it stops. A release
    // left in place is refused when the viewport has shrunk past the pointer: it is sent once more, at the nearest
    // point of the viewport, since there is no other way to release the button. A dialog is waited out first, as
    // the viewport can't be read under one. The page answers for its viewport's size, so anything but two positive
    // numbers leaves the refusal standing, and the release owed
    const releaseInside = Effect.fnUntraced(
      function*(sent: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>, refused: Protocol.ProtocolError) {
        const first = events.findIndex((event) => event._tag === "Mouse" && event.inPlace)
        ran = first
        yield* settleDialog(state, page, handle, process)
        const { result } = yield* Automation.evaluateJavaScriptFunction({
          browsingContextHandle: handle,
          // Less the scrollbars, where a release wouldn't reach the page's content
          function: "function() { return [visualViewport.width, visualViewport.height] }",
          arguments: []
        }).pipe(Protocol.on(process.automation))
        const size = resultOf(result)
        if (Option.isNone(size) || !Array.isArray(size.value)) return yield* Effect.fail(refused)
        const [width, height] = size.value as ReadonlyArray<unknown>
        if (typeof width !== "number" || typeof height !== "number" || !(width > 0 && height > 0)) {
          return yield* Effect.fail(refused)
        }
        const within = (value: number, size: number) => Math.max(0, Math.min(value, Math.floor(size) - 1))
        const releases = new Map(
          events.flatMap((event, index) => event._tag === "Mouse" && event.inPlace ? [[index, event] as const] : [])
        )
        const moved = sent.map((states, index) => {
          const event = releases.get(index)
          if (event === undefined) return states
          const location = { x: within(event.x, width), y: within(event.y, height) }
          return states.map((each) => each.sourceId === mouseId ? { ...each, location } : each)
        })
        ran = events.length
        return yield* perform(moved).pipe(Effect.tapError((error) =>
          Effect.sync(() => {
            if (outOfBounds(error)) ran = first
          })
        ))
      }
    )
    // Says which event the browser refused, so the ones after it aren't taken to have run. The window's size is
    // what Automation checks a step's point against; where it can't be read, every event may have run
    const reportStop = Automation.getBrowsingContext({ handle }).pipe(
      Protocol.on(process.automation),
      Effect.map(({ context }) => {
        const { height, width } = context.windowSize
        const index = events.findIndex((event) =>
          (event._tag === "Mouse" && !event.inPlace || event._tag === "Wheel") &&
          (Math.trunc(event.x) < 0 || Math.trunc(event.y) < 0 ||
            Math.trunc(event.x) > width || Math.trunc(event.y) > height)
        )
        if (index < 0) return
        ran = index
        Gestures.stoppedAt(events, index)
      }),
      Effect.ignore
    )
    // The sequence names only the page's window, so a window Automation no longer has is the page gone, as when a
    // press whose handler closes the page leaves its release. The page's own end may not have been seen yet. A lost
    // connection or model is the page gone too, for that reason
    const failed = (error: Protocol.ProtocolError) =>
      error.reason._tag === "Rejected" && error.reason.reason === "NoSuchTarget"
        ? Kit.gone(
          { _tag: "Page", id: page.id },
          state.endedPages.get(page.id) ?? closingReason(state, page) ?? new L1Target.PageClosed({ by: "script" })
        )
        : Kit.isLost(error)
        ? goneLost(state, page, error)
        : Kit.protocolError(error)
    const flush = Effect.suspend(() => {
      if (steps.length === 0) return Effect.void
      const sent = steps
      steps = []
      return perform(sent).pipe(
        Effect.catch((error) => {
          if (!outOfBounds(error)) return Effect.fail(error)
          // Each step is one event's, in order
          return events.some((event) => event._tag === "Mouse" && event.inPlace)
            ? releaseInside(sent, error)
            : reportStop.pipe(Effect.andThen(Effect.fail(error)))
        }),
        Effect.ensuring(Effect.sync(() => {
          for (const event of events.slice(0, ran)) countModifier(held, event)
          for (const event of events.slice(ran)) {
            if (event._tag !== "Wheel") continue
            wheel.width -= Math.round(event.deltaX)
            wheel.height -= Math.round(event.deltaY)
          }
        })),
        Effect.mapError(failed),
        // Every event was accepted, so a wait that fails or is interrupted from here owes none of them again
        Effect.andThen(
          settleDialog(state, page, handle, process).pipe(
            Effect.mapError(failed),
            Effect.onExit((exit) =>
              Exit.isFailure(exit) ? Effect.sync(() => Gestures.acknowledged(events)) : Effect.void
            )
          )
        )
      )
    })
    for (const event of events) {
      switch (event._tag) {
        case "Mouse": {
          // A state makes an event only when it names its interaction; the button is the one it moves
          const button = event.button === "none" ? heldButton(event.buttons) : capitalized(event.button)
          steps.push([
            { sourceId: "keyboard", pressedVirtualKeys: heldKeys(event.modifiers, down) },
            {
              sourceId: mouseId,
              origin: "Viewport",
              // With no location, Automation releases where the pointer is
              ...(event.inPlace ? {} : { location: { x: event.x, y: event.y } }),
              mouseInteraction: event.type === "move" ? "Move" : event.type === "down" ? "Down" : "Up",
              ...(button === undefined ? {} : { pressedButton: button })
            }
          ])
          break
        }
        case "Wheel":
          wheel.width += Math.round(event.deltaX)
          wheel.height += Math.round(event.deltaY)
          steps.push([
            { sourceId: "keyboard", pressedVirtualKeys: heldKeys(event.modifiers, down) },
            {
              sourceId: wheelId,
              origin: "Viewport",
              location: { x: event.x, y: event.y },
              delta: { width: wheel.width, height: wheel.height }
            }
          ])
          break
        case "Key": {
          const named = virtualCodes[event.code] ?? virtualKeys[event.key]
          const pressed = event.type === "down"
          countModifier(down, event)
          const keys = heldKeys(event.modifiers, down)
          steps.push([{
            sourceId: "keyboard",
            pressedVirtualKeys: pressed && named !== undefined && !keys.includes(named) ? [...keys, named] : keys,
            ...(pressed && named === undefined ? { pressedCharKey: event.key } : {})
          }])
          break
        }
        case "InsertText":
          // Automation inserts text only by key: L1 inserts it through the engine (`textInsertion`)
          return yield* Effect.die(new Error("Stock WebKit inserts text through the engine, never as input"))
      }
    }
    yield* flush
    if (page.target !== undefined) yield* waitFrameDiscovery(state, page.target)
  }
)

// ── Frames and nodes ──────────────────────────────────────────────────────────────────────────────────────

// A frame's Automation handle: the main frame's is "", a child's found among its parent's children by its
// window mark (QUIRKS.md, Q228). The page handle is confirmed separately in automation.ts.
const mainFrameHandle = "" as Automation.FrameHandle
/** The page's world of a frame's current document. */
export const pageWorldOf = (frame: FrameEntry) =>
  [...(frame.document?.realms ?? [])].find((each) =>
    each.world._tag === "Main" && !each.ended && each.contextId !== undefined
  )

/**
 * Whether Automation's frame is `candidate`: a mark Automation leaves on the frame's window, which the inspector
 * looks for in the candidate's, removed at once. Every new child-frame pairing is confirmed this way.
 */
const isMarked = Effect.fnUntraced(function*(
  process: WebKitAutomation.Process,
  handle: Automation.BrowsingContextHandle,
  frameHandle: Automation.FrameHandle,
  candidate: FrameEntry
) {
  const document = candidate.document
  const realm = pageWorldOf(candidate)
  if (candidate.removed || realm === undefined) return false
  const mark = JSON.stringify(`__strider_frame_${crypto.randomUUID().replaceAll("-", "")}`)
  const inFrame = (body: string) =>
    Automation.evaluateJavaScriptFunction({
      browsingContextHandle: handle,
      frameHandle,
      function: `function() { ${body} }`,
      arguments: []
    }).pipe(Protocol.on(process.automation))
  return yield* inFrame(`Object.defineProperty(window, ${mark}, { value: true, configurable: true })`).pipe(
    Effect.andThen(
      Runtime.evaluate({
        expression: `Object.hasOwn(window, ${mark})`,
        contextId: realm.contextId as Runtime.ExecutionContextId,
        returnByValue: true,
        doNotPauseOnExceptionsAndMuteConsole: true
      }).pipe(Protocol.on(realm.session))
    ),
    Effect.map((reply) => reply.result.value === true),
    Effect.orElseSucceed(() => false),
    Effect.ensuring(inFrame(`delete window[${mark}]`).pipe(Effect.ignore)),
    Effect.map((confirmed) => confirmed && !candidate.removed && candidate.document === document && !realm.ended)
  )
})

/** Which of `candidates` is Automation's frame, confirmed by a temporary mark on its window. */
export const matchFrame = Effect.fnUntraced(function*(
  process: WebKitAutomation.Process,
  handle: Automation.BrowsingContextHandle,
  frameHandle: Automation.FrameHandle,
  candidates: ReadonlyArray<FrameEntry>
) {
  for (const candidate of candidates) {
    if (yield* isMarked(process, handle, frameHandle, candidate)) return Option.some(candidate)
  }
  return Option.none<FrameEntry>()
})

/** A frame's Automation handle, found by its parent's, from the main frame down. */
export const frameHandleOf = (
  state: State,
  frame: FrameEntry,
  handle: Automation.BrowsingContextHandle,
  process: WebKitAutomation.Process
): Effect.Effect<Option.Option<Automation.FrameHandle>, Adapter.AdapterError> =>
  Effect.gen(function*() {
    if (frame.parent === undefined) return Option.some(mainFrameHandle)
    const known = state.frameHandles.get(frame)
    if (known !== undefined) return Option.some(known)
    const parent = yield* frameHandleOf(state, frame.parent, handle, process)
    if (Option.isNone(parent)) return Option.none()
    // Confirm each child window in the parent's frame order; document fingerprints are not identity.
    for (let ordinal = 0; ordinal < 1000; ordinal++) {
      const child = yield* Automation.resolveChildFrameHandle({
        browsingContextHandle: handle,
        frameHandle: parent.value,
        ordinal
      }).pipe(Protocol.on(process.automation), Effect.map(({ result }) => result), answered)
      // Past the last frame, Automation answers with the main frame's handle (QUIRKS.md, Q227)
      if (Option.isNone(child) || child.value === mainFrameHandle) break
      if (yield* isMarked(process, handle, child.value, frame)) {
        state.frameHandles.set(frame, child.value)
        return Option.some(child.value)
      }
    }
    return Option.none()
  })

/**
 * Automation's node handle for a bound element, found by its path from the inspector's object. An element that keeps
 * another window's prototypes is refused under `capability`, and, once the page replaces its global `Node`, an element
 * that isn't an `instanceof` the replacement under `replacedCapability`.
 */
const nodeHandleOf = Effect.fnUntraced(function*(
  state: State,
  node: Adapter.NodeBinding,
  capability: string,
  replacedCapability: string
) {
  const document = yield* documentOf(state, node.document)
  const frame = document.frame
  const target = yield* targetOf(frame.page)
  const handle = yield* pageHandleOf(state, frame.page)
  const process = yield* processOfContext(state, frame.page.context)
  const frameHandle = yield* frameHandleOf(state, frame, handle, process)
  if (Option.isNone(frameHandle)) {
    return yield* Effect.fail(Kit.gone({ _tag: "Document", id: node.document }, new L1Target.DocumentReplaced({})))
  }
  // WebKit's binding is the element's object id, in the page's world. Its path is the child index of each element
  // down from the document, a list for each tree it is in: one for the document, and one more for each open shadow
  // root it is inside, entered through its host. The page can change between the two calls, so the element is also
  // marked, and Automation's resolver takes only the element that carries the mark: the path finds it, the mark
  // confirms it is the bound one. The mark is removed once the element is resolved, or not.
  const mark = JSON.stringify(`__strider_node_${crypto.randomUUID().replaceAll("-", "")}`)
  // Automation makes a node handle only for a value that is an `instanceof` the global `Node` of the page's world, as
  // it reads it when it runs: otherwise it copies the value's properties one by one, and fails. Two cases fail that
  // check. An element created in another window's document keeps that window's prototypes, even once adopted here.
  // And a page that replaces its global `Node` makes the check fail for an element the replacement doesn't recognize
  // (a function: Automation copies the element and finds it cyclic), or throw (`null`); one that still recognizes
  // elements, such as `Node` bound back to the original, lets them through. The resolver makes the same check, and when it fails answers
  // which of the two it is: the global `Node` is the page's own when it is the one the engine kept as the document
  // started, or, with none kept, when the document itself is an instance of it.
  const otherWindow = JSON.stringify("__strider_other_window_element")
  // Both sides read the tree through the DOM's own getters, from the constructors kept as the document started, not
  // off the nodes: a form's named controls shadow its members, so a control named `previousElementSibling` would be
  // read as the form's sibling. The path counts an element's preceding element siblings, and the resolver walks the
  // same number of element siblings from its parent's first element child.
  const treeGetters =
    `const apply = Reflect.apply, constructors = globalThis[Symbol.for("@usestrider/browser/constructors")], ` +
    `prototypeOf = (name) => (constructors?.[name] ?? globalThis[name]).prototype, ` +
    `getter = (prototype, name) => Object.getOwnPropertyDescriptor(prototype, name).get; ` +
    `const parent = getter(prototypeOf("Node"), "parentNode"), nodeType = getter(prototypeOf("Node"), "nodeType"), ` +
    `previous = getter(prototypeOf("Element"), "previousElementSibling"), ` +
    `next = getter(prototypeOf("Element"), "nextElementSibling"), ` +
    `firstOfElement = getter(prototypeOf("Element"), "firstElementChild"), ` +
    `firstOfDocument = getter(prototypeOf("Document"), "firstElementChild"), ` +
    `firstOfFragment = getter(Object.getPrototypeOf(prototypeOf("ShadowRoot")), "firstElementChild"), ` +
    `shadowRoot = getter(prototypeOf("Element"), "shadowRoot"), host = getter(prototypeOf("ShadowRoot"), "host");`
  const replacedNode = JSON.stringify("__strider_replaced_node")
  const onNode = (functionDeclaration: string) =>
    Runtime.callFunctionOn({
      objectId: node.binding as Runtime.RemoteObjectId,
      functionDeclaration,
      returnByValue: true
    }).pipe(
      Protocol.on(target.session),
      Effect.mapError((error) =>
        error.reason._tag === "Rejected" && error.reason.reason === "NoSuchObject"
          ? Kit.gone({ _tag: "Document", id: node.document }, new L1Target.DocumentReplaced({}))
          : Kit.protocolError(error)
      )
    )
  const found = yield* onNode(
    `function() { Object.defineProperty(this, ${mark}, { value: true, configurable: true }); ${treeGetters} const indexOf = (e) => { let i = 0; for (let s = apply(previous, e, []); s; s = apply(previous, s, [])) i++; return i }; const trees = []; for (let e = this; e;) { const steps = []; let n = e; for (let p = apply(parent, n, []); p && apply(nodeType, p, []) === 1; p = apply(parent, n, [])) { steps.unshift(indexOf(n)); n = p } const root = apply(parent, n, []); if (!root) return null; steps.unshift(indexOf(n)); trees.unshift(steps); e = apply(nodeType, root, []) === 11 ? apply(host, root, []) : null } return JSON.stringify(trees) }`
  ).pipe(
    Effect.flatMap(({ result }) =>
      automationOf(
        process,
        Automation.evaluateJavaScriptFunction({
          browsingContextHandle: handle,
          frameHandle: frameHandle.value,
          function:
            `function(path) { if (path === null) return null; ${treeGetters} const child = (root, index) => { let found = apply(nodeType, root, []) === 9 ? apply(firstOfDocument, root, []) : apply(nodeType, root, []) === 11 ? apply(firstOfFragment, root, []) : apply(firstOfElement, root, []); for (let i = 0; found && i < index; i++) found = apply(next, found, []); return found }; let root = document, found = null; for (const steps of JSON.parse(path)) { if (!root) return null; for (const index of steps) { found = child(root, index); if (!found) return null; root = found } root = apply(shadowRoot, found, []) } if (!Object.hasOwn(found, ${mark})) return null; try { if (found instanceof Node) return found } catch {} const kept = globalThis[Symbol.for("@usestrider/browser/constructors")]?.Node; let own; try { own = kept === undefined ? document instanceof Node : Node === kept } catch { own = false } return own ? ${otherWindow} : ${replacedNode} }`,
          arguments: [JSON.stringify(result.value)]
        })
      )
    ),
    Effect.ensuring(onNode(`function() { delete this[${mark}] }`).pipe(Effect.ignore))
  )
  const reference = Option.getOrNull(resultOf(found.result)) as Record<string, string> | string | null
  if (reference === JSON.parse(otherWindow)) {
    return yield* Effect.fail(Kit.unsupported(
      capability,
      "the element keeps the prototypes of another window, as one created in an iframe's document does, and stock WebKit's Automation makes no node handle for it"
    ))
  }
  if (reference === JSON.parse(replacedNode)) {
    return yield* Effect.fail(Kit.unsupported(
      replacedCapability,
      "the page replaced its global Node, and stock WebKit's Automation makes a node handle only for an instance of the page's current Node"
    ))
  }
  const nodeHandle = reference === null || typeof reference === "string" ? undefined : Object.values(reference)[0]
  // An element its document no longer holds, or no longer at its path
  if (nodeHandle === undefined) {
    return yield* Effect.fail(Kit.gone({ _tag: "Document", id: node.document }, new L1Target.DocumentReplaced({})))
  }
  return { frame, handle, process, frameHandle: frameHandle.value, nodeHandle: nodeHandle as Automation.NodeHandle }
})

/**
 * The frame an iframe, a frame, an object, or an embed holds, as Automation resolves it (an object's or embed's by
 * its place among the window's frames), then the inspector's frame showing the same document. An object or embed whose
 * frame can't be told that way is refused as `Unsupported`.
 */
export const contentFrameLaunched = Effect.fnUntraced(function*(state: State, node: Adapter.NodeBinding) {
  const { frame: held } = yield* documentOf(state, node.document)
  return yield* childFrameOf(state, node).pipe(reportingGone(state, held.page, node.document))
})

const childFrameOf = Effect.fnUntraced(function*(state: State, node: Adapter.NodeBinding) {
  const { frame, frameHandle, handle, nodeHandle, process } = yield* nodeHandleOf(
    state,
    node,
    "frames.contentFrame",
    "frames.contentFrame"
  )
  const resolveChild = (by: { readonly nodeHandle: Automation.NodeHandle } | { readonly ordinal: number }) =>
    Automation.resolveChildFrameHandle({ browsingContextHandle: handle, frameHandle, ...by })
      .pipe(Protocol.on(process.automation), Effect.map(({ result }) => result), answered)
  let child = yield* resolveChild({ nodeHandle })
  // Automation finds an iframe's or a frame's frame by its element, and an object's or embed's only by its place
  // among the window's frames
  if (Option.isNone(child) || child.value === mainFrameHandle) {
    const ordinal = yield* heldFrameOrdinal(state, node)
    if (ordinal !== undefined) child = yield* resolveChild({ ordinal })
  }
  // An element that holds no frame, or one whose document hasn't loaded yet; the main frame's handle is
  // Automation's answer for no frame at all (QUIRKS.md, Q227)
  if (Option.isNone(child) || child.value === mainFrameHandle) return Option.none<L1Target.NavigableId>()
  if (frame.page.target !== undefined) yield* waitFrameDiscovery(state, frame.page.target)
  const matched = yield* matchFrame(process, handle, child.value, [...frame.children])
  if (Option.isNone(matched)) return Option.none<L1Target.NavigableId>()
  state.frameHandles.set(matched.value, child.value)
  return Option.some(matched.value.id)
})

/**
 * Where the window an `object` or `embed` holds is among its window's frames: `undefined` for another element, or one
 * that holds none. An `embed` gives no window of its own, so it is the one whose `frameElement` it is, which only a
 * window of the same site says. The frames in a shadow tree aren't among them. So this fails where an `object` has a
 * window that isn't listed, and where an `embed` that isn't found sits in a shadow tree or a window can't be read.
 */
const heldFrameOrdinal = Effect.fnUntraced(function*(state: State, node: Adapter.NodeBinding) {
  const document = yield* documentOf(state, node.document)
  const target = yield* targetOf(document.frame.page)
  const { result } = yield* Runtime.callFunctionOn({
    objectId: node.binding as Runtime.RemoteObjectId,
    functionDeclaration: "function() { const object = this instanceof HTMLObjectElement; " +
      "if (!object && !(this instanceof HTMLEmbedElement)) return -1; " +
      "const held = object ? this.contentWindow : undefined; if (held === null) return -1; " +
      "let unread = false; for (let i = 0; i < window.length && i < 1000; i++) { " +
      "if (object) { if (window[i] === held) return i; continue } " +
      "let element; try { element = window[i].frameElement } catch {} " +
      "if (element === this) return i; if (element === undefined) unread = true } " +
      "return object || unread || this.getRootNode() !== this.ownerDocument ? -2 : -1 }",
    returnByValue: true
  }).pipe(Protocol.on(target.session), Effect.mapError(Kit.protocolError))
  if (result.value === -2) {
    return yield* Effect.fail(Kit.unsupported(
      "frames.contentFrame",
      "stock WebKit can't say which frame an object or embed holds in a shadow root, or an embed showing another site's document"
    ))
  }
  return typeof result.value === "number" && result.value >= 0 ? result.value : undefined
})

/** Whether a node is in its document, where Automation can find it. */
export const isConnectedLaunched = Effect.fnUntraced(function*(state: State, node: Adapter.NodeBinding) {
  const document = yield* documentOf(state, node.document)
  const target = yield* targetOf(document.frame.page)
  const { result } = yield* Runtime.callFunctionOn({
    objectId: node.binding as Runtime.RemoteObjectId,
    functionDeclaration: "function() { return this.isConnected }",
    returnByValue: true
  }).pipe(
    Protocol.on(target.session),
    Effect.mapError(Kit.protocolError),
    reportingGone(state, document.frame.page, node.document)
  )
  return result.value === true
})

/**
 * A file input's files, through the element Automation finds by its path: nothing is clicked, and the element's
 * identity is confirmed by a temporary mark (`nodeHandleOf`).
 */
export const setInputFilesLaunched = Effect.fnUntraced(function*(
  state: State,
  node: Adapter.NodeBinding,
  files: ReadonlyArray<string>
) {
  if (state.automation !== undefined) {
    for (const file of files) {
      if (yield* state.automation.isFolder(file)) {
        return yield* Effect.fail(Kit.unsupported("upload.folders", "WebKit's Automation file input takes files only"))
      }
    }
  }
  const { frame } = yield* documentOf(state, node.document)
  yield* Effect.gen(function*() {
    const { frameHandle, handle, nodeHandle, process } = yield* nodeHandleOf(
      state,
      node,
      "upload.otherWindowInput",
      "upload.replacedNode"
    )
    yield* automationOf(
      process,
      Automation.setFilesForInputFileUpload({
        browsingContextHandle: handle,
        frameHandle,
        nodeHandle,
        filenames: [...files]
      })
    )
  }).pipe(reportingGone(state, frame.page, node.document))
})
