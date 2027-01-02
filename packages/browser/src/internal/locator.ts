/**
 * Locators (API.md, Locators, actions, and actionability). A locator is data: the engine's
 * steps, resolved again on every attempt. Built: the queries and chainers, frames, every read, every action,
 * `evaluate` and `snapshot`.
 *
 * A frame locator is a boundary in the steps: the runtime resolves each document's part
 * with that document's engine. An action in a frame answers its point in the frame's viewport; it is mapped through
 * the place of each iframe on the way, outermost last, and the pointer must reach the iframe at that point in each
 * parent document as well as the element in its own.
 *
 * An action checks in rounds in the page, at each frame, until its checks pass; then it takes the page's input
 * permit, checks once more and does its part in the page (focus, select, scroll), and sends its input, built from
 * the page's input state (`input.ts`). A pointer gesture is guarded while its receivesPointer check is on: the target
 * document's guard requires the first trusted event to land in the element that must receive the pointer (the
 * element's nearest enclosing button or link in the flat tree, or else the element, which a form field or editable
 * element always is), and every other live, non-navigating document on the page carries a lightweight stray-document
 * guard that stops any trusted gesture-start event (`pointerdown`, `mousedown`, `touchstart`) landing there instead,
 * except the frames the target itself shows where the gesture starts, which carry a witness that only notes it.
 * If a guard stops the gesture, and neither the target document nor a witness saw a press first, the page never sees
 * it and the action checks again. With `receivesPointer` off, nothing is armed, and the input lands on whatever is at
 * the point.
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
import * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as AriaRole from "../AriaRole.ts"
import * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import type * as FileInput from "../FileInput.ts"
import type * as JSHandle from "../JSHandle.ts"
import type * as Keyboard from "../Keyboard.ts"
import * as Locator from "../Locator.ts"
import type * as Mouse from "../Mouse.ts"
import * as Protocol from "../protocol/Protocol.ts"
import * as Reason from "../Reason.ts"
import type * as Snapshot from "../Snapshot.ts"
import * as Target from "../Target.ts"
import * as Access from "./access.ts"
import * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Devices from "./devices.ts"
import * as DurationInput from "./durationInput.ts"
import * as Engine from "./engine.ts"
import * as Evaluation from "./evaluation.ts"
import type * as Execution from "./execution.ts"
import * as FileInputImpl from "./fileInput.ts"
import * as Filters from "./filters.ts"
import * as FrameImpl from "./frame.ts"
import * as FunctionSource from "./functionSource.ts"
import type * as Geometry from "./geometry.ts"
import * as Input from "./input.ts"
import * as Keys from "./keys.ts"
import type { Locate, Owner } from "./locatorOwner.ts"
import * as Matrix from "./matrix.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Recorders from "./recorders.ts"
import * as Redaction from "./redaction.ts"
import * as Runtime from "./runtime.ts"
import * as Snapshots from "./snapshot.ts"
import { describeSteps, matcher, place, queries, type Relative, roleStep, selectorStep } from "./steps.ts"
import * as Tags from "./tags.ts"

// ── Locators ──────────────────────────────────────────────────────────────────────────────────────────────

/** The answer of a gesture's guards where a press was written to a frame that detached and nothing says where it went. */
const pressUnknown = Symbol("pressUnknown")

// Each armed guard's token, unique in the process, which its verdict names
let guardTokens = 0

/** The frames `stable` waits for unless the call says otherwise. */

const defaultFrames = 2

type CheckSet = Omit<Engine.Checks, "stable"> & { readonly stable: boolean }

/**
 * A round that passed: the engine's answer with its point in the page's viewport, where it ran, and the map to the
 * page of each frame on the way, outermost first.
 */
interface Ready {
  readonly response: Extract<Engine.Response, { _tag: "Ready" }>
  readonly routed: Runtime.Routed
  readonly path: Adapter.InputFrame["path"]
  /** Each iframe's box as the round saw it hold still. */
  readonly seen?: Runtime.Answer["seen"]
  /** The point in the viewport of the element's own document. */
  readonly local: { readonly x: number; readonly y: number } | null
}

/** The checks each action documents (API.md, Locators, actions, and actionability). */
const pointerChecks: CheckSet = {
  rendered: true,
  visible: true,
  enabled: true,
  editable: false,
  notInert: true,
  inViewport: true,
  stable: true,
  receivesPointer: true
}
// Hover activates nothing, so a disabled element is hovered like any other
const hoverChecks: CheckSet = { ...pointerChecks, enabled: false }
const editChecks: CheckSet = {
  rendered: false,
  visible: true,
  enabled: true,
  editable: true,
  notInert: true,
  inViewport: false,
  stable: false,
  receivesPointer: false
}
const focusChecks: CheckSet = { ...editChecks, visible: false, enabled: false, editable: false }
const scrollChecks: CheckSet = { ...focusChecks, notInert: false, stable: true }
const selectChecks: CheckSet = { ...editChecks, editable: false, notInert: false }
const noChecks: CheckSet = { ...focusChecks, notInert: false }

const checksFor = (defaults: CheckSet, checks: Locator.Checks | undefined): Engine.Checks => ({
  rendered: checks?.rendered ?? defaults.rendered,
  visible: checks?.visible ?? defaults.visible,
  enabled: checks?.enabled ?? defaults.enabled,
  editable: checks?.editable ?? defaults.editable,
  notInert: checks?.notInert ?? defaults.notInert,
  inViewport: checks?.inViewport ?? defaults.inViewport,
  stable: checks?.stable === false || (checks?.stable === undefined && !defaults.stable)
    ? 0
    : typeof checks?.stable === "object"
    ? checks.stable.frames
    : defaultFrames,
  receivesPointer: checks?.receivesPointer ?? defaults.receivesPointer
})

/** What a timeout says of an action's input that may have reached the page, where the action says nothing more. */
const sentInput =
  "The input was sent and the browser hadn't confirmed it by the deadline; a dialog it opened may still be deciding"

/** What a `NotReady` reason says, as a timeout's hint, suggesting focus emulation only where the backend has it. */

export const explain = (reason: Engine.NotReady, frames: number, emulatesFocus: boolean): string => {
  switch (reason._tag) {
    case "NoMatch":
      return "Nothing matched the locator"
    case "NotVisible":
      return "The element isn't visible"
    case "Disabled":
      return "The element is disabled"
    case "Inert":
      return `The element is inert: ${reason.by} has the inert attribute` +
        (reason.dialog === undefined ? "" : `, and a modal dialog, ${reason.dialog}, is open`)
    case "BlockedByModal":
      return `A modal dialog, ${reason.dialog}, blocks the element`
    case "OutsideViewport":
      return reason.unscrolled === true
        ? "The element has no action point in the viewport, and the inViewport check is off, so it wasn't scrolled into view"
        : "The element is outside the viewport, even after it was scrolled into view"
    case "NotStable":
      return `${
        reason.frame === undefined ? "The element" : `The iframe ${reason.frame}, on the way to the element,`
      } kept moving: its box changed within ${frames} frames`
    case "NoRenderingOpportunity":
      return "The page rendered no frame: a page in the background under system focus, such as the opener of a popup on Chromium, may render none; page.activate brings it to the front" +
        (emulatesFocus
          ? ", and a context with emulated focus, Chromium's default, keeps every page rendering: newContext({ focus: \"emulated\" }) asks for it"
          : "")
    case "Covered":
      return `Another element covers the element's action point: ${reason.by}`
    case "NoPointerEvents":
      return `${reason.element} doesn't receive pointer events: its pointer-events is none`
    case "Intercepted":
      return `The element was covered when the input arrived, and the page never saw it: ${reason.by}`
    case "ReadOnly":
      return "The element is read-only"
    case "NoSuchOption":
      return `The select has no option with that ${reason.option}`
    case "DisabledOption":
      return `The select's option with that ${reason.option}, or its optgroup, is disabled`
    case "UnmappableFrame":
      return `${reason.backend} can't map a point through a frame on the way to the element: ${reason.why}`
    case "PreparingFocus":
      return `Focus was being moved from ${reason.from} before filling the target`
  }
}

/** A ref that no longer points at its node, and what to do about it. */
export const staleRef = (why: Engine.Stale): Locator.StaleRef =>
  new Locator.StaleRef({
    why,
    hint: why === "Replaced"
      ? "The ref's document was replaced; take a new snapshot"
      : why === "Detached"
      ? "The ref's node was removed from its document; take a new snapshot"
      : why === "Suspended"
      ? "The ref's document is in the back/forward cache; take a new snapshot"
      : why === "BindingLost"
      ? "The page's engine was installed again, and its refs went with it; take a new snapshot"
      : "No snapshot of this document gave this ref; use one of a snapshot's refs"
  })

const LocatorTypeId = "~@usestrider/browser/Locator"

/**
 * An HTML drag the page dispatches, run in the isolated world with the element and the
 * target: untrusted events sharing one `DataTransfer`, in the order HTML's drag-and-drop model fires them, with a
 * drop only where the `dragover` was canceled. Its points are the ones the action's checks found for the element and
 * the target, in the document's viewport, so a target partly out of view is dropped on in its visible part; the
 * target's events go to the element at its point when that is in the target in the flat tree. Returns what came of it:
 * `"unsupported"`, before anything is dispatched, when the document has no native `DataTransfer` or `DragEvent`.
 */
const syntheticDrag = (
  source: Element,
  target: Element,
  start: { readonly x: number; readonly y: number },
  end: { readonly x: number; readonly y: number },
  keys: { readonly altKey: boolean; readonly ctrlKey: boolean; readonly metaKey: boolean; readonly shiftKey: boolean }
): "dropped" | "refused" | "canceled" | "unsupported" => {
  if (typeof DataTransfer !== "function" || typeof DragEvent !== "function") return "unsupported"
  // Node kinds, told by brand rather than with instanceof: a node keeps the prototypes of the window that made it, so
  // one adopted from an iframe's document is no instance of this window's Element. Where this runs in the page's
  // world, the getters come from the originals kept as the document started, so a page's replaced globals don't count
  const keptConstructors = (globalThis as any)[Symbol.for("@usestrider/browser/constructors")] as
    | Partial<typeof globalThis>
    | undefined
  const nodeTypeGetter = Object.getOwnPropertyDescriptor((keptConstructors?.Node ?? Node).prototype, "nodeType")!.get!
  const hostGetter = Object.getOwnPropertyDescriptor((keptConstructors?.ShadowRoot ?? ShadowRoot).prototype, "host")!
    .get!
  const nodeTypeOf = (value: unknown): number => {
    if (typeof value !== "object" || value === null) return 0
    try {
      return Reflect.apply(nodeTypeGetter, value, [])
    } catch {
      return 0
    }
  }
  const isElement = (value: unknown): value is Element => nodeTypeOf(value) === 1
  const isShadowRoot = (value: unknown): value is ShadowRoot => {
    if (nodeTypeOf(value) !== 11) return false
    try {
      Reflect.apply(hostGetter, value, [])
      return true
    } catch {
      return false
    }
  }
  const root = target.getRootNode()
  let hit = isShadowRoot(root)
    ? root.elementFromPoint(end.x, end.y)
    : target.ownerDocument.elementFromPoint(end.x, end.y)
  while (hit !== null && hit.shadowRoot !== null) {
    const shadow = hit.shadowRoot
    const answer = shadow.elementFromPoint(end.x, end.y)
    const inner = answer !== null && answer.getRootNode() === shadow
      ? answer
      : shadow.elementsFromPoint(end.x, end.y)[0]
    if (inner === undefined || inner.getRootNode() !== shadow) break
    hit = inner
  }
  const contains = (ancestor: Element, node: Element) => {
    for (let current: Node | null = node; current !== null;) {
      if (current === ancestor) return true
      current = isElement(current) && current.assignedSlot !== null
        ? current.assignedSlot
        : isShadowRoot(current)
        ? current.host
        : current.parentNode
    }
    return false
  }
  const over = hit !== null && contains(target, hit) ? hit : target
  const dataTransfer = new DataTransfer()
  const fire = (element: Element, type: string, at: { readonly x: number; readonly y: number }) =>
    element.dispatchEvent(
      new DragEvent(type, {
        bubbles: true,
        cancelable: type !== "dragleave" && type !== "dragend",
        composed: true,
        dataTransfer,
        clientX: at.x,
        clientY: at.y,
        ...keys
      })
    )
  if (!fire(source, "dragstart", start)) return "canceled"
  fire(source, "drag", start)
  fire(over, "dragenter", end)
  const accepted = !fire(over, "dragover", end)
  if (accepted) fire(over, "drop", end)
  else {
    dataTransfer.dropEffect = "none"
    fire(over, "dragleave", end)
  }
  fire(source, "dragend", end)
  return accepted ? "dropped" : "refused"
}

const syntheticDragOutcome = Evaluation.fromRemoteLiteral(
  ["dropped", "refused", "canceled", "unsupported"],
  "Locator.dragTo"
)

/** How a snapshot of this owner's page makes the locator for a ref. */
export const locatorOn = (owner: Owner): Locate => (steps, label) => new LocatorImpl(owner, steps, label)

/** The actions that send input, which a page showing its actions annotates. */
const annotatedActions = new Set([
  "Locator.click",
  "Locator.dblclick",
  "Locator.hover",
  "Locator.tap",
  "Locator.check",
  "Locator.uncheck",
  "Locator.dragTo",
  "Locator.fill",
  "Locator.press",
  "Locator.pressSequentially",
  "Locator.selectOption",
  "Locator.clear"
])

/** What `readJSProperty` found: the value at its path, or how many elements matched when that isn't one. */
type JSPropertyRead =
  | { readonly _tag: "Value"; readonly value: unknown }
  | { readonly _tag: "Unmatched"; readonly matches: number }

/**
 * A call's deadline, still to be worded. A call made inside an action's attempt leaves it so: the action's `Timeout`
 * says what the action saw, which the call knows nothing of.
 */
type DeadlineFailure = Extract<Runtime.SendFailure, { readonly _tag: "Deadline" }>

/** Builds a `Timeout` for a `Deadline` send failure, marking it when a pending cross-document navigation caused it. */
const deadlineTimeout = (
  record: Operation.Record,
  failure: Extract<Runtime.SendFailure, { readonly _tag: "Deadline" }>
): Deadline.Timeout => {
  const timeout = record.timeout(Option.fromUndefinedOr(failure.hint))
  return failure.pendingNavigation === true ? Operation.markPendingNavigationTimeout(timeout) : timeout
}

/** How a call to a fill's guard fails. */
type FillGuardFailure = Locator.LocatorError | Target.TargetGone | Deadline.Timeout | DeadlineFailure

/** Reads a property path from an element in the page: a step through anything but an object reads `undefined`. */
const readPath = (element: Element, path: ReadonlyArray<string>): unknown => {
  let value: unknown = element
  for (const key of path) {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

/** Makes the next of an action's calls to a page's documents, one to the document of `frame`. */
type InTurn = <A, E, R>(frame: Target.NavigableId, call: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

/**
 * How an action's calls to several of a page's documents are sent, one sequence's in the order they are passed. Where
 * the backend's answers are better asked for in turn (`Adapter.answersInTurn`), each call starts once the one before
 * it has answered, or that one's frame has or starts a navigation, for {@link Adapter.turnsMillis} in all, so a
 * document that never answers holds up the others no longer; elsewhere they start together. A call whose own frame, or
 * a frame above it, has or starts a navigation doesn't wait for its turn, since its document may answer only until that
 * navigation commits. Those behind it still wait for the ones ahead of it, and not for it.
 */
const takingTurns = (runtime: Runtime.Runtime, page: Model.PageEntry): Effect.Effect<InTurn> =>
  runtime.model.adapter.answersInTurn !== true
    ? Effect.succeed((_frame, call) => call)
    : Effect.map(BrowserClock.after(Adapter.turnsMillis), (together) => {
      let previous: Effect.Effect<unknown> | undefined
      return <A, E, R>(frame: Target.NavigableId, call: Effect.Effect<A, E, R>) => {
        const before = previous
        // Whether the call goes ahead of its turn, for a navigation
        const turn = Effect.suspend(() =>
          Runtime.pendingNavigation(page.state.getUnsafe(), page.id, frame) !== undefined
            ? Effect.succeed(true)
            : before === undefined
            ? Effect.succeed(false)
            : Effect.raceAllFirst([
              Effect.as(before, false),
              Effect.as(Effect.flatMap(BrowserClock.left(together), BrowserClock.sleep), false),
              Effect.as(Runtime.navigationPending(page, frame), true)
            ])
        )
        const sent = Deferred.makeUnsafe<void>()
        const answered = Deferred.makeUnsafe<void>()
        const own = Deferred.await(sent).pipe(
          Effect.andThen(
            Effect.raceFirst(Deferred.await(answered), Runtime.navigationPending(page, frame))
          )
        )
        previous = before === undefined ? own : Effect.andThen(before, own)
        return turn.pipe(
          Effect.flatMap((early) =>
            Effect.suspend(() => {
              Deferred.doneUnsafe(sent, Effect.void)
              // One sent early gives up its place for good: its navigation may end before the next call looks
              if (early) Deferred.doneUnsafe(answered, Effect.void)
              return call
            })
          ),
          // An interrupted call was never answered, and the ones waiting behind it are interrupted with it
          Effect.onExit((exit) => Exit.hasInterrupts(exit) ? Effect.void : Deferred.succeed(answered, undefined))
        )
      }
    })

export class LocatorImpl extends Inspectable.Class implements Locator.Locator {
  readonly [LocatorTypeId] = LocatorTypeId as typeof LocatorTypeId
  readonly owner: Owner
  readonly steps: ReadonlyArray<Engine.Step>
  readonly label: Option.Option<string>
  constructor(owner: Owner, steps: ReadonlyArray<Engine.Step>, label: Option.Option<string> = Option.none()) {
    super()
    this.owner = owner
    this.steps = steps
    this.label = label
  }

  get description(): Option.Option<string> {
    return this.label
  }

  /** How the locator reads in code, or its label. */
  get displayName(): string {
    return Option.getOrElse(this.label, () => `page.${describeSteps(this.steps)}`)
  }

  get diagnosticDescription(): Redaction.LocatorDescription {
    return Redaction.makeLocatorDescription(
      this.displayName,
      Option.match(this.label, {
        onNone: () => `page.${describeSteps(this.steps, "strict")}`,
        onSome: (label) => Redaction.locatorDescription(label, "strict")
      })
    )
  }

  private with(steps: ReadonlyArray<Engine.Step>) {
    return new LocatorImpl(this.owner, steps)
  }

  // Queries, relative to this locator
  getByRole(role: AriaRole.AriaRole, options?: Locator.RoleOptions) {
    return this.with([...this.steps, roleStep(role, options)])
  }
  getByText(text: string | RegExp, options?: Locator.TextOptions) {
    return this.with([...this.steps, { _tag: "Text", matcher: matcher(text, options?.exact) }])
  }
  getByLabel(text: string | RegExp, options?: Locator.TextOptions) {
    return this.with([...this.steps, { _tag: "Label", matcher: matcher(text, options?.exact) }])
  }
  getByPlaceholder(text: string | RegExp, options?: Locator.TextOptions) {
    return this.with([...this.steps, { _tag: "Placeholder", matcher: matcher(text, options?.exact) }])
  }
  getByAltText(text: string | RegExp, options?: Locator.TextOptions) {
    return this.with([...this.steps, { _tag: "AltText", matcher: matcher(text, options?.exact) }])
  }
  getByTitle(text: string | RegExp, options?: Locator.TextOptions) {
    return this.with([...this.steps, { _tag: "Title", matcher: matcher(text, options?.exact) }])
  }
  getByTestId(id: string | RegExp) {
    return this.with([...this.steps, {
      _tag: "TestId",
      matcher: matcher(id, true),
      attribute: testIdAttribute(this.owner)
    }])
  }
  locator(selector: string | Locator.XPath | Locator.ReadonlyLocator) {
    return Locator.isLocator(selector)
      ? this.with([...this.steps, {
        _tag: "Chain",
        steps: relativeTo(this.steps, this.samePageLocator(selector, "locator"), "Locator.locator")
      }])
      : this.with([...this.steps, selectorStep(selector)])
  }
  get page() {
    return this.owner.handle()
  }

  // Chainers
  within(other: Locator.ReadonlyLocator) {
    const outer = this.samePageLocator(other, "within")
    return this.with([...outer.steps, { _tag: "Chain", steps: relativeTo(outer.steps, this, "Locator.within") }])
  }
  frame(iframe: Locator.ReadonlyLocator): Locator.FrameLocator {
    const other = this.samePageLocator(iframe, "frame")
    const mine = Runtime.split(this.steps)
    const theirs = Runtime.split(other.steps)
    if (JSON.stringify(mine.frames) !== JSON.stringify(theirs.frames) || mine.searched !== theirs.searched) {
      throw new Error("Locator.frame: the iframe's locator is in another frame than this one")
    }
    // The iframe under this locator: its own steps when it was built from this one, or its query applied here
    const steps = startsWith(other.steps, this.steps) ? other.steps : [...this.steps, ...theirs.last]
    return frameLocator(this.owner, steps)
  }
  filter(options: Locator.FilterOptions) {
    return this.with([...this.steps, {
      _tag: "Filter",
      hasText: options.hasText === undefined ? null : matcher(options.hasText, false),
      hasNotText: options.hasNotText === undefined ? null : matcher(options.hasNotText, false),
      has: options.has === undefined ? null : place(options.has as Relative, testIdAttribute(this.owner)),
      hasNot: options.hasNot === undefined ? null : place(options.hasNot as Relative, testIdAttribute(this.owner)),
      visible: options.visible ?? null
    }])
  }
  and(other: Locator.ReadonlyLocator) {
    return this.with([...this.steps, { _tag: "And", other: this.sameDocument(other, "and") }])
  }
  or(other: Locator.ReadonlyLocator) {
    return this.with([...this.steps, { _tag: "Or", other: this.sameDocument(other, "or") }])
  }
  nth(index: number) {
    return this.with([...this.steps, { _tag: "Nth", index }])
  }
  get first() {
    return this.with([...this.steps, { _tag: "First" }])
  }
  get last() {
    return this.with([...this.steps, { _tag: "Last" }])
  }
  describe(label: string) {
    return new LocatorImpl(this.owner, this.steps, Option.some(label))
  }

  // The other locator's steps in this one's document; one from another page or frame is a mistake in the code, a
  // defect
  private sameDocument(other: Locator.ReadonlyLocator, member: string): ReadonlyArray<Engine.Step> {
    if (!(other instanceof LocatorImpl) || other.owner.page.id !== this.owner.page.id) {
      throw new Error(`Locator.${member}: the other locator belongs to another page`)
    }
    const mine = Runtime.split(this.steps)
    const theirs = Runtime.split(other.steps)
    if (JSON.stringify(mine.frames) !== JSON.stringify(theirs.frames) || mine.searched !== theirs.searched) {
      throw new Error(`Locator.${member}: the other locator is in another frame`)
    }
    return theirs.last
  }

  // ── Reads ──

  get count() {
    return this.read(
      "Locator.count",
      { op: "count", steps: this.steps },
      (response, id) =>
        response._tag === "Count"
          ? Effect.succeed(response.count)
          : this.unmatched("Locator.count", response, id)
    )
  }

  get boundingBox() {
    const operation = "Locator.boundingBox"
    return Effect.scoped(Effect.gen({ self: this }, function*() {
      yield* Access.check(this.owner.grant)
      const record = yield* Operation.record
      const runtime = this.owner.runtime
      const sendFailure = (failure: Runtime.SendFailure) =>
        failure._tag === "Deadline"
          ? deadlineTimeout(record, failure)
          : this.sendFailure(operation, failure, record)
      const noMatch = () =>
        Effect.fail(
          this.error(
            operation,
            new Locator.NoMatch({ hint: "A read never waits for a match; Expect waits for what it expects" }),
            record.id
          )
        )
      const release = (node: Adapter.NodeBinding) => Operation.detached(runtime.model.adapter.releaseNodes([node]))
      const resolve = () =>
        Effect.acquireRelease(
          Runtime.element(runtime, this.owner.page, this.steps, record.id, record.budget.at).pipe(
            Effect.mapError(sendFailure)
          ),
          (found) => found._tag === "Found" ? release(found.node) : Effect.void
        )
      const found = yield* resolve()
      if (found._tag === "Response") {
        if (found.response._tag === "NoMatch") return yield* noMatch()
        return yield* this.unmatched(operation, found.response, record.id)
      }
      const read = (node: Adapter.NodeBinding, kind: Geometry.Kind) =>
        runtime.model.adapter.geometry(node, kind).pipe(
          Effect.mapError((error) => this.adapterFailure(operation, error, record.id))
        )
      const target = yield* read(found.node, "bounds")
      if (target.data.quads.length === 0) return Option.none<Locator.BoundingBox>()
      let points = target.data.quads.flat()
      let space = target.document
      const documents = [...found.routed.hops.map((hop) => hop.document), found.routed.document]
      for (let index = found.routed.hops.length - 1; index >= 0; index--) {
        const hop = found.routed.hops[index]!
        const parent = yield* Effect.acquireRelease(
          Runtime.elementIn(
            runtime,
            hop.document,
            hop.steps,
            { scroll: false },
            record.id,
            found.routed.hops.slice(0, index)
          ).pipe(
            Effect.mapError(sendFailure)
          ),
          (parent) => Option.isSome(parent) && parent.value._tag === "Found" ? release(parent.value.node) : Effect.void
        )
        if (Option.isNone(parent)) return yield* noMatch()
        if (parent.value._tag === "Response") {
          if (parent.value.response._tag === "NoMatch") return yield* noMatch()
          return yield* this.unmatched(operation, parent.value.response, record.id)
        }
        const node = parent.value.node
        const frame = yield* runtime.model.adapter.contentFrame(node).pipe(
          Effect.mapError((error) => this.adapterFailure(operation, error, record.id))
        )
        if (Option.isNone(frame) || frame.value !== hop.frame) return yield* noMatch()
        const active = yield* runtime.model.documentOf(hop.frame)
        if (Option.isNone(active) || active.value !== documents[index + 1]) return yield* noMatch()
        const needsMapping = space === documents[index + 1]
        if (!needsMapping && !documents.slice(0, index + 1).includes(space)) return yield* noMatch()
        const geometry = yield* read(node, needsMapping ? "frame" : "bounds")
        if (geometry.data.quads.length === 0) return Option.none<Locator.BoundingBox>()
        if (needsMapping) {
          if (geometry.data.matrix === null) {
            return yield* Effect.fail(
              this.error(
                operation,
                new Reason.Unsupported({
                  capability: operation,
                  backend: runtime.backend,
                  hint: "The browser did not expose the frame's projected plane"
                }),
                record.id
              )
            )
          }
          points = points.map((point) => Matrix.project(geometry.data.matrix!, point))
          space = geometry.document
        }
      }
      if (space !== documents[0]) return yield* noMatch()
      if (points.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) {
        return yield* Effect.fail(
          this.error(
            operation,
            new Reason.Unsupported({
              capability: operation,
              backend: runtime.backend,
              hint: "The frame projection crosses a non-finite camera plane"
            }),
            record.id
          )
        )
      }
      const x = Math.min(...points.map((p) => p.x)), y = Math.min(...points.map((p) => p.y))
      return Option.some({
        x,
        y,
        width: Math.max(...points.map((p) => p.x)) - x,
        height: Math.max(...points.map((p) => p.y)) - y
      })
    })).pipe(
      Operation.named(operation, {
        attributes: { "browser.page.id": this.owner.page.id, "browser.locator": this.diagnosticDescription }
      })
    )
  }

  get isVisible() {
    return this.read(
      "Locator.isVisible",
      { op: "visible", steps: this.steps },
      (response, id) =>
        response._tag === "Visible"
          ? Effect.succeed(response.visible)
          : this.unmatched("Locator.isVisible", response, id)
    )
  }

  get all() {
    return Effect.map(this.count, (count) => Array.from({ length: count }, (_, index) => this.nth(index)))
  }

  get normalize() {
    const operation = "Locator.normalize"
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(this.owner.grant)
      const record = yield* Operation.record
      const { id } = record
      const { runtime, page } = this.owner
      const failed = (failure: Runtime.SendFailure) =>
        failure._tag === "Deadline"
          ? deadlineTimeout(record, failure)
          : this.sendFailure(operation, failure, record)
      const request = (steps: ReadonlyArray<Engine.Step>): Engine.Request => ({
        op: "normalize",
        steps,
        testIdAttribute: testIdAttribute(this.owner)
      })
      const named = (response: Engine.Response) =>
        response._tag === "Normalized"
          ? Effect.succeed<ReadonlyArray<Engine.Step>>(response.steps)
          : response._tag === "NoMatch"
          ? Effect.fail(this.error(
            operation,
            new Locator.NoMatch({ hint: "normalize never waits for a match; Expect waits for what it expects" }),
            id
          ))
          : this.unmatched(operation, response, id)
      while (true) {
        const answer = yield* Runtime.sendRouted(runtime, page, request(this.steps), id, record.budget.at).pipe(
          Effect.mapError(failed)
        )
        const inner = yield* named(answer.response)
        const targetFrame = answer.routed.hops.at(-1)?.frame ?? page.id
        const prefixes: Array<ReadonlyArray<Engine.Step>> = []
        let navigating = false
        // Each iframe on the way, named in the document it is in, innermost first: each document is asked in its own
        // realm, so a cross-origin frame's iframe is named by its parent
        for (const [index, hop] of [...answer.routed.hops.entries()].reverse()) {
          if (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
            navigating = true
            break
          }
          const response = yield* Effect.raceFirst(
            Effect.map(
              Runtime.sendToDocument(runtime, page, hop.document, {
                ...request(hop.steps),
                ...Runtime.shownAt(answer.routed.hops, index)
              }, id).pipe(
                Effect.mapError(failed)
              ),
              (value) => ({ _tag: "Answer" as const, value })
            ),
            Effect.as(Runtime.navigationPending(page, targetFrame), { _tag: "Navigating" as const })
          )
          if (response._tag === "Navigating") {
            navigating = true
            break
          }
          const iframe = yield* named(Option.getOrElse(response.value, (): Engine.Response => ({ _tag: "NoMatch" })))
          prefixes.push([...iframe, { _tag: "Frame" }])
        }
        if (navigating) {
          yield* Runtime.awaitNavigations(page, targetFrame, id, record.budget.at).pipe(
            Effect.mapError(failed)
          )
          continue
        }
        const steps: Array<Engine.Step> = []
        for (let i = prefixes.length - 1; i >= 0; i--) {
          steps.push(...prefixes[i]!)
        }
        steps.push(...inner)
        return new LocatorImpl(this.owner, steps)
      }
    }).pipe(Operation.named(operation, {
      attributes: { "browser.page.id": this.owner.page.id, "browser.locator": this.diagnosticDescription }
    }))
  }
  get readText() {
    return this.readOne("Locator.readText", { _tag: "Text" }, (value) => value as string)
  }
  get readInnerText() {
    return this.readOne("Locator.readInnerText", { _tag: "InnerText" }, (value) => value as string)
  }
  get readValue() {
    return this.readOne("Locator.readValue", { _tag: "Value" }, (value) => value as string)
  }
  get readHtml() {
    return this.readOne("Locator.readHtml", { _tag: "Html" }, (value) => value as string)
  }
  readAttribute(name: string) {
    return this.readOne(
      "Locator.readAttribute",
      { _tag: "Attribute", name },
      (value) => Option.fromNullishOr(value as string | null)
    )
  }
  get isEditable() {
    return this.readOne("Locator.isEditable", { _tag: "Editable" }, (value) => value as boolean)
  }
  get isEnabled() {
    return this.readOne("Locator.isEnabled", { _tag: "Enabled" }, (value) => value as boolean)
  }
  get isChecked() {
    return this.readOne("Locator.isChecked", { _tag: "Checked" }, (value) => value as boolean)
  }
  /** A snapshot of the one match's subtree, now: a read, so it never waits. */
  snapshot(options?: Snapshot.Options) {
    const operation = "Locator.snapshot"
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(this.owner.grant)
      const record = yield* Operation.record
      const id = record.id
      const taken = yield* Snapshots.take(this.owner, locatorOn(this.owner), this.steps, options, id, record.budget.at)
        .pipe(
          Effect.mapError((failure) => this.sendFailure(operation, failure, record))
        )
      if (taken._tag === "Taken") return taken.snapshot as Snapshot.Snapshot<Locator.Locator>
      if (taken.response._tag === "NoMatch") {
        return yield* Effect.fail(this.error(
          operation,
          new Locator.NoMatch({ hint: "A snapshot never waits for a match; Expect waits for what it expects" }),
          id
        ))
      }
      return yield* this.unmatched(operation, taken.response, id)
    }).pipe(Operation.named(operation, {
      attributes: { "browser.page.id": this.owner.page.id, "browser.locator": this.diagnosticDescription }
    }))
  }

  /**
   * Calls `fn` in a world of the one match's document, the caller's isolated world unless another is named,
   * with the match first: resolved now, as a read is, and passed by its node binding, since the engine's world
   * isn't the caller's. Its result comes back by value, or as a handle in the caller's scope. With `unmatched`,
   * no match or several are its answer rather than a failure.
   */
  private evaluation<B, R>(
    operation: string,
    fn: Function,
    args: ReadonlyArray<unknown>,
    result: "value" | "handle",
    then: (realm: Target.RealmId, value: Adapter.RemoteValue) => Effect.Effect<B, Evaluation.Failure, R>,
    world: Adapter.World = Evaluation.isolatedWorld,
    unmatched?: (matches: number) => B
  ): Effect.Effect<B, Locator.LocatorError | Target.TargetGone | Deadline.Timeout, R> {
    const owner = this.owner
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(owner.grant)
      const record = yield* Operation.record
      const id = record.id
      const budget = record.budget
      const found = yield* Runtime.element(owner.runtime, owner.page, this.steps, id, budget.at).pipe(
        Effect.mapError((failure) => this.sendFailure(operation, failure, record))
      )
      if (found._tag === "Response") {
        const response = found.response
        if (unmatched !== undefined && (response._tag === "NoMatch" || response._tag === "Strict")) {
          return unmatched(response._tag === "NoMatch" ? 0 : response.count)
        }
        switch (response._tag) {
          case "NoMatch":
            return yield* Effect.fail(this.error(
              operation,
              new Locator.NoMatch({
                hint: "evaluate resolves the match now and never waits for it; Expect waits for it"
              }),
              id
            ))
          case "InvalidSelector":
            return yield* Effect.fail(this.invalidSelector(operation, response, id))
          default:
            return yield* this.unmatched(operation, response, id)
        }
      }
      return yield* this.callOnMatch(operation, found, fn, args, result, world, record, then)
    }).pipe(Operation.named(operation, {
      attributes: { "browser.page.id": this.owner.page.id, "browser.locator": this.diagnosticDescription }
    }))
  }

  /** Calls `fn` on a resolved match in a world of its document, as `evaluate` does. */
  private callOnMatch<B, R>(
    operation: string,
    found: Extract<Runtime.Found, { readonly _tag: "Found" }>,
    fn: Function,
    args: ReadonlyArray<unknown>,
    result: "value" | "handle",
    world: Adapter.World,
    record: Operation.Record,
    then: (realm: Target.RealmId, value: Adapter.RemoteValue) => Effect.Effect<B, Evaluation.Failure, R>
  ): Effect.Effect<B, Locator.LocatorError | Target.TargetGone | Deadline.Timeout, R> {
    const owner = this.owner
    const id = record.id
    const budget = record.budget
    return Effect.gen(function*() {
      const realm = yield* Evaluation.documentRealm(
        owner.runtime,
        Option.some(owner.page),
        found.routed.document,
        world,
        id
      )
      const rest = yield* Evaluation.toLocal(args, realm, 1)
      const group = yield* Evaluation.groupFor(owner.runtime, realm, result)
      // The call is on its way: a deadline after it can't say the function didn't run
      const value = yield* Evaluation.call(owner.runtime, {
        dispatch: record,
        realm,
        functionDeclaration: FunctionSource.declaration(fn),
        arguments: [{ _tag: "Node", node: found.node }, ...rest],
        result,
        group,
        userActivation: false,
        page: Option.some(owner.page),
        at: budget.at,
        id
      })
      return yield* then(realm, value)
    }).pipe(Effect.mapError((failure) =>
      failure._tag === "Gone"
        ? failure.error
        : failure._tag === "Deadline"
        ? (() => {
          const timeout = record.timeout(
            record.dispatch._tag === "MayHaveBeenSent"
              ? Option.some("The page didn't answer before the deadline; the function may still be running")
              : Option.fromUndefinedOr(failure.hint)
          )
          return record.dispatch._tag !== "MayHaveBeenSent" && failure.pendingNavigation === true
            ? Operation.markPendingNavigationTimeout(timeout)
            : timeout
        })()
        : this.error(operation, failure.reason, id)
    ))
  }

  /**
   * One check of `Expect.toSatisfy`: `fn`'s value on the one match now, called as `evaluate` calls it, or the
   * engine's answer when there isn't one match, which waiting may change.
   */
  satisfying(
    operation: string,
    fn: Function,
    args: ReadonlyArray<unknown>
  ): Effect.Effect<
    | { readonly _tag: "Value"; readonly value: unknown }
    | { readonly _tag: "Response"; readonly response: Engine.Response },
    Locator.LocatorError | Target.TargetGone | Deadline.Timeout
  > {
    return Effect.gen({ self: this }, function*() {
      const record = yield* Operation.record
      const found = yield* Runtime.element(this.owner.runtime, this.owner.page, this.steps, record.id, record.budget.at)
        .pipe(Effect.mapError((failure) => this.sendFailure(operation, failure, record)))
      if (found._tag === "Response") return { _tag: "Response" as const, response: found.response }
      const value = yield* this.callOnMatch(
        operation,
        found,
        fn,
        args,
        "value",
        Evaluation.isolatedWorld,
        record,
        (_realm, value) => Evaluation.fromRemote(value)
      )
      return { _tag: "Value" as const, value }
    })
  }

  evaluate<Args extends ReadonlyArray<unknown>, B>(
    fn: (element: Element, ...args: Args) => B | Promise<B>,
    ...args: Args
  ): Effect.Effect<JSHandle.Serialized<B>, Locator.LocatorError | Target.TargetGone | Deadline.Timeout> {
    return this.evaluation(
      "Locator.evaluate",
      fn,
      args,
      "value",
      (_realm, value) => Evaluation.fromRemote(value)
    ) as Effect.Effect<
      JSHandle.Serialized<B>,
      Locator.LocatorError | Target.TargetGone | Deadline.Timeout
    >
  }

  /**
   * The value at `path` from the one match, read now in its document's main world, where the page's own
   * scripts set properties, and returned by value; or how many elements matched when that isn't one.
   */
  readJSProperty(
    path: ReadonlyArray<string>
  ): Effect.Effect<JSPropertyRead, Locator.LocatorError | Target.TargetGone | Deadline.Timeout> {
    return this.evaluation<JSPropertyRead, never>(
      "Locator.readJSProperty",
      readPath,
      [path],
      "value",
      (_realm, value) => Effect.map(Evaluation.fromRemote(value), (value) => ({ _tag: "Value" as const, value })),
      { _tag: "Main" },
      (matches) => ({ _tag: "Unmatched" as const, matches })
    )
  }

  evaluateHandle<Args extends ReadonlyArray<unknown>, B>(
    fn: (element: Element, ...args: Args) => B | Promise<B>,
    ...args: Args
  ): Effect.Effect<
    JSHandle.JSHandle<Awaited<B>>,
    Locator.LocatorError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  > {
    const owner = this.owner
    return this.evaluation(
      "Locator.evaluateHandle",
      fn,
      args,
      "handle",
      (realm, value) => Evaluation.own<Awaited<B>>(owner.runtime, realm, value, Option.some(owner.page))
    )
  }

  /**
   * `frameLocator.addScriptTag` and `addStyleTag`, on the locator of its document's root: the element is resolved
   * now, as `evaluate` resolves one, for the document it is in, and the tag is added in that document's main world.
   */
  addTagIn<A>(
    operation: string,
    spec: Effect.Effect<Tags.Spec, Reason.InvalidInput>
  ): Effect.Effect<
    JSHandle.JSHandle<A>,
    Locator.LocatorError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  > {
    const owner = this.owner
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(owner.grant)
      const record = yield* Operation.record
      const id = record.id
      const tag = yield* spec.pipe(Effect.mapError((reason) => this.error(operation, reason, id)))
      const found = yield* Runtime.element(owner.runtime, owner.page, this.steps, id, record.budget.at).pipe(
        Effect.mapError((failure) => this.sendFailure(operation, failure, record))
      )
      if (found._tag === "Response") {
        return yield* found.response._tag === "NoMatch"
          ? Effect.fail(this.error(
            operation,
            new Locator.NoMatch({ hint: `${operation} finds the iframe's document now and never waits for it` }),
            id
          ))
          : this.unmatched(operation, found.response, id)
      }
      return yield* Effect.gen(function*() {
        const realm = yield* Evaluation.documentRealm(owner.runtime, Option.some(owner.page), found.routed.document, {
          _tag: "Main"
        }, id)
        return yield* Tags.insert<A>(owner.runtime, realm, owner.page, tag, record)
      }).pipe(Effect.mapError(Tags.fail(record, (reason) => this.error(operation, reason, id))))
    }).pipe(Operation.named(operation, {
      attributes: { "browser.page.id": this.owner.page.id, "browser.locator": this.diagnosticDescription }
    }))
  }

  /** Evaluates the fixed membership snapshot in the caller’s isolated world. */
  evaluateAll<Args extends ReadonlyArray<unknown>, B>(
    fn: (elements: Array<Element>, ...args: Args) => B | Promise<B>,
    ...args: Args
  ): Effect.Effect<JSHandle.Serialized<B>, Locator.LocatorError | Target.TargetGone | Deadline.Timeout> {
    const operation = "Locator.evaluateAll"
    const owner = this.owner
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(owner.grant)
      const record = yield* Operation.record
      const id = record.id
      const budget = record.budget
      if (record.left() <= 0) return yield* Effect.fail(record.timeout(Option.none()))
      yield* this.requires(operation, "isolatedWorlds", id)
      const found = yield* Runtime.elements(owner.runtime, owner.page, this.steps, id, budget.at).pipe(
        Effect.mapError((failure) => this.sendFailure(operation, failure, record))
      )
      if (found._tag === "Response") {
        const response = found.response
        switch (response._tag) {
          case "InvalidSelector":
            return yield* Effect.fail(this.invalidSelector(operation, response, id))
          default:
            return yield* this.unmatched(operation, response, id)
        }
      }
      const value = yield* Effect.gen(function*() {
        const realm = yield* Evaluation.documentRealm(
          owner.runtime,
          Option.some(owner.page),
          found.routed.document,
          Evaluation.isolatedWorld,
          id
        )
        const rest = yield* Evaluation.toLocal(args, realm, 1)
        // The call is on its way: a deadline after it can't say the function didn't run
        const result = yield* Evaluation.call(owner.runtime, {
          dispatch: record,
          realm,
          functionDeclaration: `function(...values) { return (${
            FunctionSource.declaration(fn)
          })(values.slice(0, ${found.nodes.length}), ...values.slice(${found.nodes.length})); }`,
          arguments: [...found.nodes.map((node): Adapter.LocalValue => ({ _tag: "Node", node })), ...rest],
          result: "value",
          releaseResult: true,
          userActivation: false,
          page: Option.some(owner.page),
          at: budget.at,
          id
        })
        return yield* Evaluation.fromRemote(result)
      }).pipe(Effect.mapError((failure) =>
        failure._tag === "Gone"
          ? failure.error
          : failure._tag === "Deadline"
          ? record.timeout(
            record.dispatch._tag === "MayHaveBeenSent"
              ? Option.some("The page didn't answer before the deadline; the function may still be running")
              : Option.fromUndefinedOr(failure.hint)
          )
          : this.error(operation, failure.reason, id)
      ))
      return value as JSHandle.Serialized<B>
    }).pipe(Operation.named(operation, {
      attributes: { "browser.page.id": this.owner.page.id, "browser.locator": this.diagnosticDescription }
    }))
  }

  /** A one-shot read of the one match: strict, and immediate. */
  private readOne<A>(operation: string, what: Engine.Read, value: (read: unknown) => A) {
    return this.read(operation, { op: "read", steps: this.steps, read: what }, (response, id) => {
      switch (response._tag) {
        case "Read":
          return Effect.succeed(value(response.value))
        case "NoMatch":
          return Effect.fail(this.error(
            operation,
            new Locator.NoMatch({ hint: "A read never waits for a match; Expect waits for what it expects" }),
            id
          ))
        case "Strict":
          return Effect.fail(this.strict(operation, response, id))
        case "Final":
          return Effect.fail(this.final(operation, response.final, id))
        default:
          return this.unmatched(operation, response, id)
      }
    })
  }

  // ── Actions ──

  click(options?: Locator.ClickOptions) {
    return this.pointer(
      "Locator.click",
      options,
      (state, point) =>
        Input.click(
          state,
          point,
          options?.button ?? "left",
          options?.clickCount ?? 1,
          options?.modifiers,
          options?.steps ?? 1
        ),
      { button: options?.button }
    )
  }
  dblclick(options?: Locator.DblclickOptions) {
    return this.pointer(
      "Locator.dblclick",
      options,
      (state, point) =>
        Input.click(state, point, options?.button ?? "left", 2, options?.modifiers, options?.steps ?? 1),
      { button: options?.button }
    )
  }
  tap(options?: Locator.PointerOptions) {
    return this.pointer("Locator.tap", options, (state, point) => Input.tap(state, point, options?.modifiers))
  }
  hover(options?: Locator.PointerOptions) {
    return this.pointer(
      "Locator.hover",
      options,
      (state, point) => Input.move(state, point, 1, options?.modifiers),
      { guard: false, checks: hoverChecks }
    )
  }
  check(options?: Locator.PointerOptions) {
    return this.setChecked("Locator.check", true, options)
  }
  uncheck(options?: Locator.PointerOptions) {
    return this.setChecked("Locator.uncheck", false, options)
  }
  blur(options?: Locator.ActionOptions) {
    return this.act("Locator.blur", options, noChecks, { _tag: "Blur" }, () => Effect.succeed("done" as const))
  }
  focus(options?: Locator.ActionOptions) {
    return this.act("Locator.focus", options, focusChecks, { _tag: "Focus" }, () => Effect.succeed("done" as const))
  }
  selectText(options?: Locator.ActionOptions) {
    return this.act(
      "Locator.selectText",
      options,
      { ...noChecks, visible: true },
      { _tag: "SelectText" },
      () => Effect.succeed("done" as const)
    )
  }
  scrollIntoView(options?: Locator.ActionOptions) {
    return this.act(
      "Locator.scrollIntoView",
      options,
      scrollChecks,
      { _tag: "Scroll" },
      () => Effect.succeed("done" as const)
    )
  }
  clear(options?: Locator.ActionOptions) {
    return this.fillWith("Locator.clear", "", options)
  }
  fill(value: string | Redacted.Redacted<string>, options?: Locator.ActionOptions) {
    return this.fillWith("Locator.fill", value, options)
  }
  press(key: Keyboard.Key | string, options?: Locator.PressOptions) {
    return Effect.suspend(() => {
      const layout = Devices.layoutOf(this.owner.runtime, this.owner.page)
      if (Keys.strokes(key, layout) === undefined) return Effect.fail(this.unknownKey("Locator.press", key))
      const wanted = options?.modifiers
      return Effect.flatMap(Devices.keyRefusal(this.owner), (refused) =>
        this.act(
          "Locator.press",
          options,
          focusChecks,
          { _tag: "Focus", recipient: true, forTyping: true },
          (_ready, io, record) => {
            const state = this.owner.page.inputState
            const refusal = refused(state, key, layout, wanted)
            return refusal !== undefined
              ? Effect.fail(this.error("Locator.press", refusal, record.id))
              : Effect.as(io.send(Input.type(state, key, layout, wanted)!), "done" as const)
          }
        ))
    })
  }
  pressSequentially(text: string | Redacted.Redacted<string>, options?: Locator.TypeOptions) {
    const operation = "Locator.pressSequentially"
    const value = Redacted.isRedacted(text) ? Redacted.value(text) : text
    if (typeof value !== "string") {
      return Effect.fail(this.error(
        operation,
        new Reason.InvalidInput({
          input: "text",
          expected: "a string or Redacted string",
          hint: "PressSequentially requires text"
        }),
        Operation.idNow()
      ))
    }
    const delay = options?.delay === undefined ? Option.some(0) : DurationInput.toNonNegativeMillis(options.delay)
    if (Option.isNone(delay)) {
      return Effect.fail(this.error(
        operation,
        new Reason.InvalidInput({
          input: "delay",
          expected: "a finite, non-negative duration",
          hint: "The delay between keys must fit in milliseconds"
        }),
        Operation.idNow()
      ))
    }
    const characters = Array.from(value)
    return this.act(
      operation,
      options,
      focusChecks,
      { _tag: "Focus", recipient: true, forTyping: true },
      (_ready, io, record) =>
        Effect.as(
          Effect.forEach(characters, (character, index) =>
            Effect.andThen(
              // On the deadline's clock, the browser's: Effect's would stop under TestClock (QUIRKS.md, Q235)
              index > 0 && delay.value > 0
                ? record.clock.sleep(delay.value)
                : Effect.void,
              io.send(
                Input.type(
                  this.owner.page.inputState,
                  character,
                  Devices.layoutOf(this.owner.runtime, this.owner.page)
                )!,
                [],
                index < characters.length - 1
              )
            ), { discard: true }),
          "done" as const
        ),
      { redacted: Redacted.isRedacted(text) }
    )
  }
  dispatchEvent(type: string, options?: Locator.DispatchEventOptions) {
    const operation = "Locator.dispatchEvent"
    const owner = this.owner
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(owner.grant)
      const record = yield* Operation.record
      const hint = (pendingHint?: string, pendingNavigation = false) =>
        record.dispatch._tag === "MayHaveBeenSent"
          ? Option.some("The event may have been dispatched; it will not be sent again")
          : pendingNavigation && pendingHint !== undefined
          ? Option.some(pendingHint)
          : record.pendingNavigation !== undefined
          ? Option.some(record.pendingNavigation)
          : Option.some("Waiting for one element to match the locator")
      const timedOut = (failure?: Extract<Runtime.SendFailure, { readonly _tag: "Deadline" }>) => {
        const timeout = record.timeout(hint(failure?.hint, failure?.pendingNavigation === true))
        return record.dispatch._tag !== "MayHaveBeenSent" &&
            (failure?.pendingNavigation === true || record.pendingNavigation !== undefined)
          ? Operation.markPendingNavigationTimeout(timeout)
          : timeout
      }
      const attempt = Effect.gen({ self: this }, function*() {
        if (record.left() <= 0) return yield* Effect.fail(timedOut())
        const id = record.id
        const found = yield* Runtime.elementOrNavigating(owner.runtime, owner.page, this.steps, id, record.budget.at)
          .pipe(
            Effect.mapError((failure) =>
              // With nothing seen yet, the lookup's own hint says more than the wait for a match does
              failure._tag === "Deadline" && failure.hint === undefined && record.history.length > 0
                ? timedOut(failure)
                : this.sendFailure(operation, failure, record)
            )
          )
        if (found._tag === "Navigating") return { navigating: found.frame } as const
        if (found._tag === "Response") {
          if (found.response._tag === "NoMatch") return { retry: { _tag: "NoMatch" } } as const
          return yield* this.unmatched(operation, found.response, id)
        }
        if (options?.trial === true) return "done" as const
        const targetFrame = found.routed.hops.at(-1)?.frame ?? owner.page.id
        if (Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, targetFrame) !== undefined) {
          return { navigating: targetFrame } as const
        }
        const prepared = yield* Effect.raceFirst(
          Effect.map(
            Effect.gen(function*() {
              // A frame may commit while its engine is installed; the node identifies the document that returned it.
              const realm = yield* Evaluation.documentRealm(
                owner.runtime,
                Option.some(owner.page),
                found.node.document,
                yield* Runtime.ownWorld(owner.runtime, Evaluation.isolatedWorld),
                id
              )
              const data = yield* Evaluation.toLocal([{ type, eventClass: options?.eventClass ?? "Event" }], realm)
              // Apart from Strider's own object, so the caller's `init` has every level an argument may nest
              const init = yield* Evaluation.toLocal([options?.init ?? {}], realm, 0, "args[0].init")
              return { realm, args: [...data, ...init] }
            }),
            (value) => ({ _tag: "Ready" as const, value })
          ),
          Effect.as(Runtime.navigationPending(owner.page, targetFrame), { _tag: "Navigating" as const })
        ).pipe(Effect.mapError((failure) =>
          failure._tag === "Gone"
            ? failure.error
            : failure._tag === "Deadline"
            ? timedOut()
            : this.error(operation, failure.reason, id, record.dispatch)
        ))
        if (prepared._tag === "Navigating") return { navigating: targetFrame } as const
        if (Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, targetFrame) !== undefined) {
          return { navigating: targetFrame } as const
        }
        const result = yield* Effect.gen(function*() {
          if (record.left() <= 0) return yield* Effect.fail({ _tag: "Deadline" } as const)
          const remote = yield* Evaluation.call(owner.runtime, {
            dispatch: record,
            realm: prepared.value.realm,
            functionDeclaration: dispatchDOMEvent.toString(),
            arguments: [{ _tag: "Node", node: found.node }, ...prepared.value.args],
            result: "value",
            userActivation: false,
            page: Option.some(owner.page),
            at: record.budget.at,
            id
          })
          return yield* Evaluation.fromRemote(remote)
        }).pipe(Effect.mapError((failure) =>
          failure._tag === "Gone" ?
            failure.error
            : failure._tag === "Deadline" ?
            timedOut()
            : this.error(operation, failure.reason, id, record.dispatch)
        ))
        if (result === "detached") {
          record.markNotSent()
          return { retry: { _tag: "NoMatch" } } as const
        }
        if (result === "unsupported") {
          record.markNotSent()
          return yield* Effect.fail(this.error(
            operation,
            new Reason.Unsupported({
              capability: "dom.eventConstructor",
              backend: owner.runtime.backend,
              hint: "The target document does not provide the requested native event constructor"
            }),
            id
          ))
        }
        if (result === "invalid") {
          record.markNotSent()
          return yield* Effect.fail(this.error(
            operation,
            new Reason.InvalidInput({
              input: "event initialization",
              expected: "initialization accepted by the native event constructor",
              hint: "Use fields supported by the selected event class; DOM references cannot cross by value"
            }),
            id
          ))
        }
        record.markConfirmed()
        return "done" as const
      })
      while (true) {
        record.notePendingNavigation(undefined)
        const outcome = yield* record.bound(owner.page.input.withPermit(attempt), () => hint()).pipe(
          Effect.mapError((error) =>
            Deadline.isTimeout(error) && record.dispatch._tag !== "MayHaveBeenSent" &&
              record.pendingNavigation !== undefined
              ? Operation.markPendingNavigationTimeout(error)
              : error
          )
        )
        if (outcome === "done") return
        if ("navigating" in outcome) {
          yield* Runtime.awaitNavigations(owner.page, outcome.navigating, record.id, record.budget.at).pipe(
            Effect.mapError((failure) =>
              failure._tag === "Deadline"
                ? timedOut(failure)
                : this.sendFailure(operation, failure, record)
            )
          )
          continue
        }
        record.observe(outcome.retry)
        yield* record.bound(BrowserClock.sleep(50), () => hint())
      }
    }).pipe(
      Effect.raceFirst(Runtime.pageEnded(owner.page)),
      Operation.named(operation, {
        attributes: { "browser.page.id": owner.page.id, "browser.locator": this.diagnosticDescription }
      }),
      Effect.provideService(Recorders.CurrentSubject, Option.some({ steps: this.steps, secret: false }))
    )
  }
  selectOption(choice: Locator.SelectOption | ReadonlyArray<Locator.SelectOption>, options?: Locator.ActionOptions) {
    const choices = Array.isArray(choice)
      ? choice as ReadonlyArray<Locator.SelectOption>
      : [choice as Locator.SelectOption]
    return this.act(
      "Locator.selectOption",
      options,
      selectChecks,
      { _tag: "Select", choices },
      () => Effect.succeed("done" as const),
      { result: (ready): ReadonlyArray<string> => ready.selected ?? [] }
    )
  }
  setInputFiles(files: FileInput.FileInput | ReadonlyArray<FileInput.FileInput>, options?: Locator.ActionOptions) {
    const list = Array.isArray(files) ? files as ReadonlyArray<FileInput.FileInput> : [files as FileInput.FileInput]
    const owner = this.owner
    return this.act(
      "Locator.setInputFiles",
      options,
      noChecks,
      { _tag: "FileInput" },
      (_ready, io, record) =>
        Effect.gen({ self: this }, function*() {
          const id = record.id
          const prepared = yield* this.raceNavigation(
            io.sourceFrame,
            FileInputImpl.prepare(owner.runtime, list).pipe(
              Effect.mapError((reason) => this.error("Locator.setInputFiles", reason, id))
            )
          )
          if (prepared._tag === "Navigating") return { navigating: prepared.frame } as const
          const given = prepared.value
          const budget = record.budget
          // A label stands for its file input
          const looked = yield* this.raceNavigation(
            io.sourceFrame,
            Runtime.elementOrNavigating(owner.runtime, owner.page, this.steps, id, budget.at, true).pipe(
              Effect.mapError((failure) =>
                failure._tag === "Deadline" ? failure : this.sendFailure("Locator.setInputFiles", failure, record)
              )
            )
          )
          if (looked._tag === "Navigating") return { navigating: looked.frame } as const
          const found = looked.value
          if (found._tag === "Navigating") return { navigating: found.frame } as const
          // The input went between the checks and now: check again
          if (found._tag !== "Found") return { retry: { _tag: "NoMatch" } } as const
          const targetFrame = found.routed.hops.at(-1)?.frame ?? owner.page.id
          if (given._tag === "Made") {
            const timedOut = io.unconfirmed("The page didn't answer before the deadline; the files may have been set")
            const outcome = yield* FileInputImpl.setMade(owner.runtime, found.node, given.files, {
              dispatch: record,
              page: Option.some(owner.page),
              frame: targetFrame,
              at: budget.at,
              id
            }).pipe(Effect.mapError((failure) =>
              failure._tag === "Gone"
                ? failure.error
                : failure._tag === "Deadline"
                ? timedOut()
                : this.error("Locator.setInputFiles", failure.reason, id)
            ))
            if (outcome !== "done") return { navigating: outcome.frame } as const
            return "done" as const
          }
          if (Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, targetFrame) !== undefined) {
            return { navigating: targetFrame } as const
          }
          const validated = yield* Effect.raceFirst(
            Effect.as(
              FileInputImpl.checkSelection(owner.runtime, found.node, given.kinds, {
                page: Option.some(owner.page),
                at: budget.at,
                id
              }),
              "ok" as const
            ),
            Effect.as(Runtime.navigationPending(owner.page, targetFrame), "navigating" as const)
          ).pipe(Effect.mapError((failure) =>
            failure._tag === "Gone"
              ? failure.error
              : failure._tag === "Deadline"
              ? failure
              : this.error("Locator.setInputFiles", failure.reason, id)
          ))
          if (validated === "navigating") return { navigating: targetFrame } as const
          if (Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, targetFrame) !== undefined) {
            return { navigating: targetFrame } as const
          }
          yield* owner.runtime.model.adapter.setInputFiles(found.node, given.files).pipe(
            Effect.mapError((error) =>
              !Deadline.isTimeout(error) && error.reason._tag === "FileUnreadable"
                ? this.error("Locator.setInputFiles", new Locator.FileUnreadable(error.reason), id)
                : this.adapterFailure("Locator.setInputFiles", error, id)
            )
          )
          return "done" as const
        })
    )
  }
  dragTo(target: Locator.ReadonlyLocator, options?: Locator.DragOptions) {
    const to = this.samePageLocator(target, "dragTo")
    const steps = options?.steps ?? 1
    const html = options?.html ?? "native"
    return this.pointer(
      "Locator.dragTo",
      options,
      (state, point, targetPoint) => Input.drag(state, point, targetPoint!, steps, options?.modifiers),
      {
        target: (attempt) => to.pointOf(options?.targetPosition, options?.checks?.rendered, attempt),
        draggable: (record, io) =>
          html === "native"
            // An HTML drag is a capability: Firefox never drops one, and stock WebKit's
            // Automation can't move one once GTK's drag and drop takes it over
            ? Effect.as(
              this.requires(
                "Locator.dragTo",
                "input.dragAndDrop",
                record.id,
                `dragTo(target, { html: "synthetic" }) has the page dispatch the drag's events, untrusted`
              ),
              "gesture" as const
            )
            : Effect.andThen(
              io.disarm,
              this.syntheticDrag(to, options, record, io.unconfirmed, io.sourceFrame, io.from, io.to)
            ),
        position: options?.position,
        attributes: {
          "browser.locator.target": to.diagnosticDescription,
          "browser.drag.steps": steps,
          "browser.drag.html": html
        }
      }
    )
  }

  drop(payload: Locator.DropPayload, options?: Locator.DropOptions) {
    const operation = "Locator.drop"
    const files = payload.files === undefined
      ? []
      : Array.isArray(payload.files)
      ? payload.files as ReadonlyArray<FileInput.FileInput>
      : [payload.files as FileInput.FileInput]
    const data = Object.entries(payload.data ?? {})
    const owner = this.owner
    return this.act(
      operation,
      options,
      { ...pointerChecks, rendered: false, stable: false, receivesPointer: false },
      { _tag: "Point", position: options?.position ?? null, guard: false },
      (_ready, io, record) =>
        Effect.gen({ self: this }, function*() {
          const id = record.id
          const invalid = (expected: string, hint: string) =>
            Effect.fail(this.error(operation, new Reason.InvalidInput({ input: "payload", expected, hint }), id))
          if (files.length === 0 && data.length === 0) {
            return yield* invalid("files or data to drop", "The payload has neither")
          }
          const sources = files.map(FileInputImpl.source)
          if (sources.some((from) => from._tag === "Remote")) {
            return yield* invalid(
              "FileInput.bytes or FileInput.local files",
              "A dropped file is read on this machine and built in the page, so a path on the browser's machine can't be dropped"
            )
          }
          const made = yield* Effect.forEach(
            sources,
            (from) => FileInputImpl.transferred(owner.runtime, from as Exclude<typeof from, { _tag: "Remote" }>)
          ).pipe(Effect.mapError((reason) => this.error(operation, reason, id)))
          const budget = record.budget
          const looked = yield* this.raceNavigation(
            io.sourceFrame,
            Runtime.elementOrNavigating(owner.runtime, owner.page, this.steps, id, budget.at).pipe(
              Effect.mapError((failure) =>
                failure._tag === "Deadline" ? failure : this.sendFailure(operation, failure, record)
              )
            )
          )
          if (looked._tag === "Navigating") return { navigating: looked.frame } as const
          const found = looked.value
          if (found._tag === "Navigating") return { navigating: found.frame } as const
          // The element went between the checks and now: check again
          if (found._tag !== "Found") return { retry: { _tag: "NoMatch" } } as const
          const targetFrame = found.routed.hops.at(-1)?.frame ?? owner.page.id
          const timedOut = io.unconfirmed(
            "The page didn't answer before the deadline; the drop's events may have been sent"
          )
          const outcome = yield* FileInputImpl.drop(owner.runtime, found.node, made, {
            data,
            position: options?.position === undefined ? null : { x: options.position.x, y: options.position.y },
            dispatch: record,
            page: Option.some(owner.page),
            frame: targetFrame,
            at: budget.at,
            id
          }).pipe(Effect.mapError((failure) =>
            failure._tag === "Gone"
              ? failure.error
              : failure._tag === "Deadline"
              ? timedOut()
              : this.error(operation, failure.reason, id, record.dispatch)
          ))
          if (typeof outcome === "object") return { navigating: outcome.frame } as const
          if (outcome === "unsupported") {
            record.markNotSent()
            return yield* Effect.fail(this.unsupportedDrag(operation, id))
          }
          yield* Effect.annotateCurrentSpan("browser.drop.outcome", outcome)
          if (outcome === "refused") {
            return yield* Effect.fail(this.error(
              operation,
              new Locator.DropRefused({
                hint: "No dragover handler called preventDefault, so the element got dragleave and no drop"
              }),
              id
            ))
          }
          return "done" as const
        })
    ).pipe(
      Effect.annotateSpans({ "browser.drop.files": files.length, "browser.drop.data": data.length })
    )
  }

  /** A drag or drop the document can't make: it has no native `DataTransfer` or `DragEvent` constructor. */
  private unsupportedDrag(operation: string, id: Diagnostics.OperationId) {
    return this.error(
      operation,
      new Reason.Unsupported({
        capability: "dom.eventConstructor",
        backend: this.owner.runtime.backend,
        hint: "The target document does not provide the native DataTransfer and DragEvent constructors"
      }),
      id
    )
  }

  /** Runs `effect` while `frame` has no pending cross-document navigation, yielding `{ _tag: "Navigating", frame }` if one starts. */
  private raceNavigation<A, E, R>(frame: Target.NavigableId, effect: Effect.Effect<A, E, R>) {
    return Effect.suspend(() =>
      Runtime.pendingNavigation(this.owner.page.state.getUnsafe(), this.owner.page.id, frame) !== undefined
        ? Effect.succeed({ _tag: "Navigating" as const, frame })
        : Effect.raceFirst(
          Effect.map(effect, (value) => ({ _tag: "Done" as const, value })),
          Effect.as(Runtime.navigationPending(this.owner.page, frame), { _tag: "Navigating" as const, frame })
        )
    )
  }

  /**
   * An HTML drag the page dispatches: the element and the target resolved now, in one
   * document, and the drag's events sent there from the isolated world, sharing one `DataTransfer`.
   */
  private syntheticDrag(
    to: LocatorImpl,
    options: Locator.DragOptions | undefined,
    record: Operation.Record,
    unconfirmed: (hint: string) => () => Deadline.Timeout,
    sourceFrame: Target.NavigableId,
    start: { readonly x: number; readonly y: number },
    end: { readonly x: number; readonly y: number }
  ) {
    const operation = "Locator.dragTo"
    const owner = this.owner
    const id = record.id
    return Effect.gen({ self: this }, function*() {
      const budget = record.budget
      const resolve = (locator: LocatorImpl) =>
        Runtime.elementOrNavigating(owner.runtime, owner.page, locator.steps, id, budget.at).pipe(
          Effect.mapError((failure) =>
            failure._tag === "Deadline" ? failure : locator.sendFailure(operation, failure, record)
          ),
          Effect.flatMap((found) =>
            found._tag === "Found" || found._tag === "Navigating"
              ? Effect.succeed(found)
              : found.response._tag !== "NoMatch"
              ? locator.unmatched(operation, found.response, id)
              : Effect.fail(locator.error(
                operation,
                Redaction.presetReason((preset) =>
                  new Locator.NoMatch({
                    hint: `${locator.diagnosticDescription[preset]} matched no element as the drag began`
                  })
                ),
                id
              ))
          )
        )
      const sourceOutcome = yield* this.raceNavigation(sourceFrame, resolve(this))
      if (sourceOutcome._tag === "Navigating") return { navigating: sourceOutcome.frame } as const
      const source = sourceOutcome.value
      if (source._tag === "Navigating") return { navigating: source.frame } as const
      const activeSourceFrame = source.routed.hops.at(-1)?.frame ?? owner.page.id
      const targetOutcome = yield* this.raceNavigation(activeSourceFrame, resolve(to))
      if (targetOutcome._tag === "Navigating") return { navigating: targetOutcome.frame } as const
      const target = targetOutcome.value
      if (target._tag === "Navigating") return { navigating: target.frame } as const
      if (source.routed.document !== target.routed.document) {
        return yield* Effect.fail(this.error(
          operation,
          new Reason.InvalidInput({
            input: "target",
            expected: "an element in the dragged element's document",
            hint: "A synthetic drag shares one DataTransfer, which doesn't cross documents"
          }),
          id
        ))
      }
      if (Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, activeSourceFrame) !== undefined) {
        return { navigating: activeSourceFrame } as const
      }
      const keys = options?.modifiers ?? []
      const prepared = yield* Effect.raceFirst(
        Effect.map(
          Effect.gen(function*() {
            // The library's own function: the page's world where the backend makes no other
            const realm = yield* Evaluation.documentRealm(
              owner.runtime,
              Option.some(owner.page),
              source.routed.document,
              yield* Runtime.ownWorld(owner.runtime, Evaluation.isolatedWorld),
              id
            )
            const rest = yield* Evaluation.toLocal(
              [
                { x: start.x, y: start.y },
                { x: end.x, y: end.y },
                {
                  altKey: keys.includes("Alt"),
                  ctrlKey: keys.includes("Control"),
                  metaKey: keys.includes("Meta"),
                  shiftKey: keys.includes("Shift")
                }
              ],
              realm,
              2
            )
            return { realm, rest }
          }),
          (value) => ({ _tag: "Ready" as const, value })
        ),
        Effect.as(Runtime.navigationPending(owner.page, activeSourceFrame), { _tag: "Navigating" as const })
      ).pipe(Effect.mapError((failure) =>
        failure._tag === "Gone"
          ? failure.error
          : failure._tag === "Deadline"
          ? failure
          : this.error(operation, failure.reason, id, record.dispatch)
      ))
      if (prepared._tag === "Navigating") return { navigating: activeSourceFrame } as const
      if (Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, activeSourceFrame) !== undefined) {
        return { navigating: activeSourceFrame } as const
      }
      // From here the drag's events may have been sent
      const timedOut = unconfirmed("The page didn't answer before the deadline; the drag's events may have been sent")
      const outcome = yield* Effect.gen(function*() {
        const result = yield* Evaluation.call(owner.runtime, {
          dispatch: record,
          realm: prepared.value.realm,
          functionDeclaration: syntheticDrag.toString(),
          arguments: [{ _tag: "Node", node: source.node }, { _tag: "Node", node: target.node }, ...prepared.value.rest],
          result: "value",
          userActivation: false,
          page: Option.some(owner.page),
          at: budget.at,
          id
        })
        return yield* syntheticDragOutcome(result)
      }).pipe(Effect.mapError((failure) =>
        failure._tag === "Gone"
          ? failure.error
          : failure._tag === "Deadline"
          ? timedOut()
          : this.error(operation, failure.reason, id, record.dispatch)
      ))
      if (outcome === "unsupported") {
        record.markNotSent()
        return yield* Effect.fail(this.unsupportedDrag(operation, id))
      }
      yield* Effect.annotateCurrentSpan("browser.drag.outcome", String(outcome))
      return "done" as const
    })
  }

  /** `frameLocator.resolve`: a handle on the frame this iframe locator's element holds now. */
  resolveFrame(inside: ReadonlyArray<Engine.Step>) {
    const operation = "FrameLocator.resolve"
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(this.owner.grant)
      const record = yield* Operation.record
      const { runtime, page, grant } = this.owner
      const lookup = Runtime.frameAt(runtime, page, inside, record.id, record.budget.at)
      // The whole lookup, since finding the frame may first wait for the engine, which other operations share
      const found = yield* (runtime.model.adapter.answersUnderDialog
        ? lookup
        : Effect.raceFirst(lookup, Runtime.promptBlocked(page))).pipe(
          Effect.mapError((failure) =>
            failure._tag === "Deadline"
              ? deadlineTimeout(record, failure)
              : this.sendFailure(operation, failure, record)
          )
        )
      if (found._tag === "Answer") return yield* this.unmatched(operation, found.response, record.id)
      if (found._tag === "Missing") {
        return yield* Effect.fail(
          this.error(
            operation,
            new Locator.NoMatch({ hint: "No iframe matched that holds a frame with a document" }),
            record.id
          )
        )
      }
      return FrameImpl.make({ runtime, page, grant, id: found.frame })
    }).pipe(Operation.named(operation, { attributes: { "browser.page.id": this.owner.page.id } }))
  }

  // ── Errors ──

  error(
    operation: string,
    reason: Locator.LocatorErrorReason,
    id: Diagnostics.OperationId,
    dispatch?: Diagnostics.DispatchState
  ) {
    const display = this.diagnosticDescription
    const active = Redaction.presetNow()
    const error = new Locator.LocatorError({
      operation,
      locator: display[active],
      reason,
      diagnostics: Operation.diagnostics(id, { dispatch })
    })
    return Redaction.withErrorMessage(
      error,
      (preset) => `${operation} ${display[preset]}: ${Redaction.errorMessage(reason, reason.message, preset)}`,
      active === "local" ? active : undefined
    )
  }

  strict(operation: string, response: Extract<Engine.Response, { _tag: "Strict" }>, id: Diagnostics.OperationId) {
    const visible = response.visible
    const where = response.frames === undefined ? "" : ` in ${response.frames} frames`
    return this.error(
      operation,
      new Locator.StrictViolation({
        count: response.count,
        candidates: response.candidates,
        suggestions: visible === 1
          ? [`${this.diagnosticDescription[Redaction.presetNow()]}.filter({ visible: true })`]
          : [],
        hint: response.frames !== undefined && visible !== 1
          ? `${response.count} elements match${where}, and a search across frames needs one frame; narrow the locator, or enter its frame with frame()`
          : visible === 1
          ? `${response.count} elements match${where} and 1 of them is visible; add .filter({ visible: true })`
          : `${response.count} elements match, and an action needs exactly one; narrow the locator, or pick one with nth()`
      }),
      id
    )
  }

  /** A failure no waiting mends. */
  final(operation: string, final: Engine.Final, id: Diagnostics.OperationId) {
    switch (final._tag) {
      case "WrongElement":
        return this.error(
          operation,
          new Locator.WrongElement({
            expected: final.expected,
            element: final.element,
            hint: final.hint ?? "The locator found an element of another kind; narrow it to the one meant"
          }),
          id
        )
      case "NotEditable":
        return this.error(
          operation,
          new Locator.NotEditable({
            element: final.element,
            hint: "Only inputs, textareas, and contenteditable elements take text"
          }),
          id
        )
      case "Refused":
        return this.error(
          operation,
          new Reason.InvalidInput({
            input: "value",
            expected: `a value ${final.element} takes`,
            hint: "Use a value the input accepts, such as a finite number for number inputs or 2026-10-23 for dates"
          }),
          id
        )
    }
  }

  private unknownKey(operation: string, key: string) {
    return this.error(
      operation,
      new Reason.InvalidInput({
        input: "key",
        expected: "a UI Events key value, such as \"Enter\" or \"a\", or one character",
        hint: `${JSON.stringify(key)} isn't a key`
      }),
      Operation.idNow()
    )
  }

  private unexpected(response: Engine.Response): Effect.Effect<never> {
    return Effect.die(new Error(`The engine answered ${response._tag} unexpectedly`))
  }

  /**
   * An answer that isn't the one asked for: several matches, an iframe on the way that isn't one, a selector that
   * doesn't parse, a ref that went stale, or a bug.
   */
  unmatched(
    operation: string,
    response: Engine.Response,
    id: Diagnostics.OperationId
  ): Effect.Effect<never, Locator.LocatorError> {
    switch (response._tag) {
      case "Strict":
        return Effect.fail(this.strict(operation, response, id))
      case "Final":
        return Effect.fail(this.final(operation, response.final, id))
      case "InvalidSelector":
        return Effect.fail(this.invalidSelector(operation, response, id))
      case "StaleRef":
        return Effect.fail(this.error(operation, staleRef(response.why), id))
      default:
        return this.unexpected(response)
    }
  }

  /** Maps a failure to send a request onto the operation's errors: a deadline as the record's `Timeout`. */
  sendFailure(operation: string, failure: Execution.Failure, record: Operation.Record) {
    switch (failure._tag) {
      case "Timeout":
      case "TargetGone":
        return failure
      case "Gone":
        return failure.error
      case "Reason":
        return this.error(operation, failure.reason, record.id)
      case "Deadline":
        return failure.error ?? deadlineTimeout(record, failure)
    }
  }

  private adapterFailure(
    operation: string,
    error: Adapter.AdapterError | Deadline.Timeout,
    id: Diagnostics.OperationId
  ) {
    const mapped = Operation.fromAdapter(error, id, this.owner.runtime.backend)
    return mapped._tag !== "Reason"
      ? mapped.error
      : this.error(operation, mapped.reason, id)
  }

  /** Fails with `Unsupported` when the backend reports a capability as unsupported. */
  requires(operation: string, capability: string, id: Diagnostics.OperationId, instead?: string) {
    return Effect.flatMap(SubscriptionRef.get(this.owner.runtime.model.adapter.capabilities), (capabilities) => {
      const entry = capabilities.entries.find((each) => each.name === capability)
      return entry === undefined || entry.status !== "unsupported" ? Effect.void : Effect.fail(this.error(
        operation,
        new Reason.Unsupported({
          capability,
          backend: this.owner.runtime.backend,
          hint: [
            entry.limitations.join("; ") || `${this.owner.runtime.backend} can't do this`,
            ...(instead === undefined
              ? []
              : [instead])
          ].join("; ")
        }),
        id
      ))
    })
  }

  private read<A>(
    operation: string,
    request: Engine.Request,
    answer: (response: Engine.Response, id: Diagnostics.OperationId) => Effect.Effect<A, Locator.LocatorError>
  ) {
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(this.owner.grant)
      const record = yield* Operation.record
      const id = record.id
      const response = yield* Runtime.send(this.owner.runtime, this.owner.page, request, id, record.budget.at).pipe(
        Effect.mapError((failure) =>
          failure._tag === "Deadline"
            ? deadlineTimeout(record, failure)
            : this.sendFailure(operation, failure, record)
        )
      )
      if (response._tag === "InvalidSelector") {
        return yield* Effect.fail(this.invalidSelector(operation, response, id))
      }
      return yield* answer(response, id)
    }).pipe(Operation.named(operation, {
      attributes: { "browser.page.id": this.owner.page.id, "browser.locator": this.diagnosticDescription }
    }))
  }

  invalidSelector(
    operation: string,
    response: Extract<Engine.Response, { _tag: "InvalidSelector" }>,
    id: Diagnostics.OperationId
  ) {
    return this.error(
      operation,
      Redaction.presetReason((preset) =>
        new Reason.InvalidInput({
          input: "selector",
          expected: response.kind === "role"
            ? "a role query with supported state filters"
            : response.kind === "xpath"
            ? "an XPath expression"
            : "a CSS selector",
          hint: Redaction.selectorError(response.selector, response.message, preset)
        })
      ),
      id
    )
  }

  /** The other locator, which must belong to this page. */
  private samePageLocator(other: Locator.ReadonlyLocator, member: string): LocatorImpl {
    if (!(other instanceof LocatorImpl) || other.owner.page.id !== this.owner.page.id) {
      throw new Error(`Locator.${member}: the other locator belongs to another page`)
    }
    return other
  }

  /**
   * A drag target's point, with visibility/viewport checks and without pointer coverage or stability checks, as a
   * check of the drag's `attempt`.
   */
  pointOf(position: Mouse.Point | undefined, rendered: boolean | undefined, attempt: object): Effect.Effect<
    | {
      readonly _tag: "Point"
      readonly point: { readonly x: number; readonly y: number; readonly frame?: Target.NavigableId }
      /** The point in the viewport of the target's own document. */
      readonly local: { readonly x: number; readonly y: number }
    }
    | { readonly _tag: "NotReady"; readonly reasons: ReadonlyArray<Engine.NotReady> }
    | Runtime.Navigating,
    Locator.LocatorError | Target.TargetGone | Deadline.Timeout | DeadlineFailure
  > {
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(this.owner.grant)
      // A drag's target, found inside the drag: its record, and its deadline
      const record = yield* Operation.record
      const id = record.id
      const answer = yield* this.owner.page.execution.action(
        this.owner.runtime,
        this.owner.page,
        {
          op: "act",
          steps: this.steps,
          checks: checksFor(pointerChecks, { rendered, stable: false, receivesPointer: false }),
          cap: Runtime.roundCap(record.left()),
          action: {
            _tag: "Point",
            position: position === undefined ? null : { x: position.x, y: position.y },
            guard: false
          },
          apply: false
        },
        id,
        record.budget.at,
        true,
        attempt
      ).pipe(
        Effect.mapError((failure) =>
          failure._tag === "Deadline" ? failure : this.sendFailure("Locator.dragTo", failure, record)
        )
      )
      // A round a locator handler restarted saw nothing to report
      if ("_tag" in answer) {
        return answer._tag === "Navigating" ? answer : { _tag: "NotReady", reasons: [] } as const
      }
      const response = answer.response
      // What the target's check saw, recorded as the action's own check records it
      if (response._tag === "NotReady") {
        return {
          _tag: "NotReady",
          reasons: response.checked ? [...response.history, response.reason] : response.history
        } as const
      }
      if (response._tag !== "Ready" || response.point === null) {
        return yield* this.unmatched("Locator.dragTo", response, id)
      }
      if (answer.routed.hops.length === 0) {
        return { _tag: "Point", point: response.point, local: response.point } as const
      }
      const translated = yield* this.translate(
        answer.routed,
        response.point,
        { visible: true, notInert: true, inViewport: true, receivesPointer: false },
        id
      ).pipe(
        Effect.mapError((failure) =>
          failure._tag === "Deadline" ? failure : this.sendFailure("Locator.dragTo", failure, record)
        )
      )
      if (translated._tag === "Navigating") return translated
      // The frame the point is in, which decides where the gesture's input is sent
      const frame = answer.routed.hops.at(-1)!.frame
      if (translated._tag === "Unsettled") return { _tag: "NotReady", reasons: [] } as const
      return translated._tag === "Point"
        ? { _tag: "Point", point: { ...translated.point, frame }, local: response.point } as const
        : { _tag: "NotReady", reasons: [translated.reason] } as const
    })
  }

  /** `check` and `uncheck`: nothing when it is already so; else a pointer action, checking the result unless trial. */
  private setChecked(operation: string, checked: boolean, options: Locator.PointerOptions | undefined) {
    const expected = checked ? "checked" : "unchecked"
    return Effect.gen({ self: this }, function*() {
      const now = yield* this.readOne(
        operation,
        { _tag: "Checked", followLabel: true, uncheck: !checked },
        (value) => value as boolean
      ).pipe(
        Effect.catchIf(
          (error): error is Locator.LocatorError => Locator.isLocatorError(error) && error.reason._tag === "NoMatch",
          () => Effect.succeed(undefined)
        )
      )
      if (now === checked) return
      yield* this.pointer(
        operation,
        options,
        (state, point) => Input.click(state, point, "left", 1, options?.modifiers),
        { checked: true }
      )
      if (options?.trial === true) return
      yield* this.readOne(operation, { _tag: "Checked", followLabel: true }, (value) => value as boolean).pipe(
        Effect.flatMap((after) =>
          after === checked
            ? Effect.void
            : Effect.flatMap(Operation.record, ({ id }) =>
              Effect.fail(this.error(
                operation,
                new Locator.StateUnchanged({
                  expected,
                  hint: "The click reached it and its state didn't change; the page may prevent it"
                }),
                id
              )))
        ),
        // The click has completed, so the browser took its input: a page that ends now may have been closed by it
        Runtime.completesOnOwnClose(this.owner.page, () => true)
      )
    }).pipe(Operation.named(operation, {
      attributes: { "browser.page.id": this.owner.page.id, "browser.locator": this.diagnosticDescription }
    }))
  }

  /** `fill` and `clear`: the contents selected in the page and the value inserted, or set for a non-text input. */
  private fillWith(
    operation: string,
    value: string | Redacted.Redacted<string>,
    options: Locator.ActionOptions | undefined
  ) {
    const text = Redacted.isRedacted(value) ? Redacted.value(value) : value
    if (typeof text !== "string") {
      return Effect.fail(this.error(
        operation,
        new Reason.InvalidInput({
          input: "value",
          expected: "a string or Redacted string",
          hint: "Fill requires text"
        }),
        Operation.idNow()
      ))
    }
    return this.act(
      operation,
      options,
      editChecks,
      { _tag: "Fill", value: text },
      (ready, io) => {
        if (ready.fill === "set") return Effect.succeed("done" as const)
        const events: ReadonlyArray<Adapter.InputEvent> = text === ""
          ? Input.press(this.owner.page.inputState, Keys.definition("Delete")!)
          // An input is sent a line break that Chromium's insertion takes as text
          : [{
            _tag: "InsertText",
            text: ready.crlf === true && this.owner.runtime.model.adapter.textInsertion === "native" ? "\r\n" : text
          }]
        return ready.fill === "guarded" ? io.guardFill(events) : Effect.as(io.sendFill(events), "done" as const)
      },
      { redacted: Redacted.isRedacted(value) }
    )
  }

  /**
   * A pointer action: the checks, then under the permit the point, a guard armed on the element when the
   * receivesPointer check is on, the gesture, and the guard asked whether it stopped the gesture, in which case the
   * action checks again.
   */
  private pointer(
    operation: string,
    options: Locator.PointerOptions | undefined,
    gesture: (
      state: Input.State,
      point: { readonly x: number; readonly y: number },
      target: { readonly x: number; readonly y: number } | undefined
    ) => ReadonlyArray<Adapter.InputEvent>,
    extra: {
      readonly guard?: boolean
      /** The action's default checks, which `options.checks` overrides. */
      readonly checks?: CheckSet
      readonly checked?: boolean
      /** The drag's destination point, checked in the action's attempt. */
      readonly target?: (attempt: object) => Effect.Effect<
        | {
          readonly _tag: "Point"
          readonly point: { readonly x: number; readonly y: number; readonly frame?: Target.NavigableId }
          readonly local: { readonly x: number; readonly y: number }
        }
        | { readonly _tag: "NotReady"; readonly reasons: ReadonlyArray<Engine.NotReady> }
        | Runtime.Navigating,
        Locator.LocatorError | Target.TargetGone | Deadline.Timeout | DeadlineFailure
      >
      /** For an HTML drag: send the gesture, or say it was done another way. */
      readonly draggable?: (
        record: Operation.Record,
        io: {
          readonly sourceFrame: Target.NavigableId
          readonly disarm: Effect.Effect<void>
          readonly unconfirmed: (hint: string) => () => Deadline.Timeout
          /** The element's checked point and the target's, each in the viewport of its own document. */
          readonly from: { readonly x: number; readonly y: number }
          readonly to: { readonly x: number; readonly y: number }
        }
      ) => Effect.Effect<
        "gesture" | "done" | { readonly navigating: Target.NavigableId },
        Locator.LocatorError | Target.TargetGone | Deadline.Timeout | DeadlineFailure
      >
      readonly position?: Mouse.Point | undefined
      readonly button?: Mouse.Button | undefined
      readonly attributes?: Readonly<Record<string, unknown>> | undefined
    } = {}
  ) {
    const owner = this.owner
    // The guard is the receivesPointer check applied to the first trusted event: an action that turned the check
    // off means its input to land on whatever covers the element, so nothing is armed to stop it
    const guard = (extra.guard ?? true) &&
      (options?.checks?.receivesPointer ?? pointerChecks.receivesPointer)
    const at = extra.position ?? options?.position
    const position = at === undefined ? null : { x: at.x, y: at.y }
    // A drag's destination, checked in each attempt after the source's last check, so a trial and a drag the page
    // dispatches check it too, and kept for the gesture the attempt sends
    let target: { readonly x: number; readonly y: number; readonly frame?: Target.NavigableId } | undefined
    let targetLocal: { readonly x: number; readonly y: number } | undefined
    const checkTarget = extra.target
    const checkAlso = checkTarget === undefined ? undefined : (io: {
      readonly attempt: object
      readonly sourceFrame: Target.NavigableId
    }) =>
      Effect.gen(function*() {
        target = undefined
        targetLocal = undefined
        if (Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, io.sourceFrame) !== undefined) {
          return { navigating: io.sourceFrame } as const
        }
        const resolved = yield* Effect.raceFirst(
          checkTarget(io.attempt),
          Effect.as(
            Runtime.navigationPending(owner.page, io.sourceFrame),
            { _tag: "Navigating" as const, frame: io.sourceFrame }
          )
        )
        if (resolved._tag === "Navigating") {
          return { navigating: resolved.frame } as const
        }
        if (resolved._tag !== "Point") {
          return { retry: resolved.reasons } as const
        }
        const navigating =
          Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, io.sourceFrame) !== undefined
            ? io.sourceFrame
            : resolved.point.frame !== undefined &&
                Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, resolved.point.frame) !==
                  undefined
            ? resolved.point.frame
            : undefined
        if (navigating !== undefined) {
          return { navigating } as const
        }
        target = resolved.point
        targetLocal = resolved.local
        return "ready" as const
      })
    return this.act(
      operation,
      options,
      extra.checks ?? pointerChecks,
      { _tag: "Point", position, guard, checked: extra.checked },
      (ready, io, record) =>
        Effect.gen({ self: this }, function*() {
          const state = owner.page.inputState
          // A drag the page dispatches carries its modifiers in its events, which every backend can
          if (ready.draggable && extra.draggable !== undefined) {
            const dragged = yield* extra.draggable(record, { ...io, from: io.local!, to: targetLocal! })
            if (dragged === "done") return "done" as const
            if (dragged !== "gesture") return dragged
          }
          if (Input.anyModifier(state, options?.modifiers)) {
            yield* this.requires(operation, "input.pointerModifiers", record.id)
          }
          if (extra.button === "back" || extra.button === "forward") {
            yield* this.requires(operation, "input.sideButtons", record.id)
          }
          const events = gesture(state, ready.point!, target)
          if (guard) {
            const armed = yield* io.armOthers(target?.frame)
            if (armed !== "armed") {
              return armed
            }
          }
          yield* io.send(events, target === undefined ? [] : [target.frame ?? this.owner.page.id])
          const last = events.findLast((event): event is Extract<Adapter.InputEvent, { _tag: "Mouse" }> =>
            event._tag === "Mouse"
          )
          if (last !== undefined) {
            state.position = { x: last.x, y: last.y }
          }
          if (!guard) {
            return "done" as const
          }
          const blocked = yield* io.disarmSent(
            events.filter((event) =>
              (event._tag === "Mouse" && event.type === "down") || (event._tag === "Touch" && event.type === "start")
            ).length
          )
          return Option.isSome(blocked)
            ? { retry: { _tag: "Intercepted", by: blocked.value } as Engine.NotReady }
            : "done" as const
        }).pipe(
          // A guard left armed would stop the page's next gesture: non-interrupt failures await disarm on
          // non-navigating frames, while interrupts detach immediately via underPermit's ensuring finalizer.
          Effect.onError((cause) => guard && !Cause.hasInterruptsOnly(cause) ? io.disarm : Effect.void)
        ),
      { attributes: extra.attributes, checkAlso }
    )
  }

  /**
   * Sends a native insertion, or an empty fill's Delete key, into a watched field, and fails when none of the text went
   * in or nothing was deleted. One that gets `input`, or that the page cancels, is reported through the backend's
   * binding (`decided`), and a fill that has that report once its input is answered sends nothing more. One without
   * it, as where the text went nowhere or the report comes after the reply, or on a backend with no binding, asks what
   * became of it, and takes whichever answers first. Where the page can't be asked, as when its document ended, the
   * fill stands.
   */
  private sendWatched(
    operation: string,
    document: Target.DocumentId,
    watch: string,
    record: Operation.Record,
    events: ReadonlyArray<Adapter.InputEvent>,
    send: (
      events: ReadonlyArray<Adapter.InputEvent>,
      lands: ReadonlyArray<Target.NavigableId>,
      more: boolean,
      taken: Effect.Effect<boolean, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>
    ) => Effect.Effect<void, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>,
    decided: Deferred.Deferred<string | null> | undefined,
    answered: () => void
  ) {
    const owner = this.owner
    const taken = Effect.gen({ self: this }, function*() {
      // `dispatchInput` returns once the model holds every fact received before the insertion's reply. The page's call
      // can come after that reply, as Chromium doesn't order the two, and then races the read
      // Whether nothing went in, or none where the page didn't say, which leaves the watch to be removed
      const answer = decided !== undefined && Deferred.isDoneUnsafe(decided)
        ? Option.some(false)
        : yield* Effect.raceFirst(
          Runtime.sendToDocument(
            owner.runtime,
            owner.page,
            document,
            { op: "insertionRead", watch },
            record.id,
            false
          ).pipe(
            Effect.map(
              Option.flatMap((response) =>
                response._tag === "Insertion" ? Option.some(response.nothing) : Option.none()
              )
            ),
            Effect.orElseSucceed(() => Option.none<boolean>())
          ),
          // The page's call can still arrive, as where the input navigates and Chromium holds the read
          Effect.raceFirst(
            Effect.as(Runtime.promptBlocked(owner.page).pipe(Effect.ignore), Option.none<boolean>()),
            decided === undefined ? Effect.never : Effect.as(Deferred.await(decided), Option.some(false))
          )
        )
      if (Option.isSome(answer)) answered()
      const nothing = Option.getOrElse(answer, () => false)
      if (!nothing) return true
      return yield* Effect.fail(this.nothingEdited(operation, record, events))
    })
    return send(events, [], false, taken)
  }

  /** The failure of a fill whose input, which the browser took, put no text in or deleted none. */
  private nothingEdited(operation: string, record: Operation.Record, events: ReadonlyArray<Adapter.InputEvent>) {
    return this.error(
      operation,
      new Reason.BackendFailure({
        kind: "Rejected",
        ...(events.some((event) => event._tag === "InsertText")
          ? {
            method: "insertText",
            hint: "The element is unchanged: it stopped taking text or lost the focus before the text reached it. " +
              "Another field may have changed"
          }
          : {
            method: "input",
            hint: "The element is unchanged: it stopped taking text or lost the focus before the deletion. " +
              "Another field may have changed"
          })
      }),
      record.id,
      record.dispatch
    )
  }

  /** Brackets a design-mode insertion, including interruption while its guard is being installed. */
  private guardFill(
    operation: string,
    routed: Runtime.Routed,
    record: Operation.Record,
    events: ReadonlyArray<Adapter.InputEvent>,
    delivered: () => boolean,
    send: (
      events: ReadonlyArray<Adapter.InputEvent>,
      lands: ReadonlyArray<Target.NavigableId>,
      more: boolean,
      taken: Effect.Effect<boolean, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>
    ) => Effect.Effect<void, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>
  ) {
    const model = this.owner.runtime.model
    const page = this.owner.page
    const guard = `${page.id}:fill:${++guardTokens}`
    const targets = [
      ...routed.hops.map((hop, index) => ({
        frame: index === 0 ? page.id : routed.hops[index - 1]!.frame,
        document: hop.document,
        steps: hop.steps,
        ancestor: true,
        identity: hop.identity,
        shown: Runtime.shownAt(routed.hops, index)
      })),
      {
        frame: routed.hops.at(-1)?.frame ?? page.id,
        document: routed.document,
        steps: Runtime.split(this.steps).last,
        ancestor: false,
        identity: undefined,
        shown: Runtime.shownAt(routed.hops, routed.hops.length)
      }
    ]
    const documents = targets.map((target) => target.document)
    const targetFrame = routed.hops.at(-1)?.frame ?? page.id
    // Taken now, while the documents are there: one that ends leaves the model, and its end with it
    const entries = new Map(
      documents.flatMap((document) => Option.toArray(model.document(document))).map((entry) => [
        entry.id,
        entry
      ])
    )
    // A document that is gone to a call has ended, or its end is coming: its realm can go first. Once the model has
    // folded it, a page that closed with it, as by the input's own handler, fails as the page's end; a document that
    // another replaced fails as unconfirmed.
    const ended = Effect.fnUntraced(function*(document: Target.DocumentId) {
      const entry = entries.get(document)
      if (entry !== undefined) yield* Deferred.await(entry.ended).pipe(BrowserClock.until(record.budget.at))
      if (Deferred.isDoneUnsafe(page.closed)) return yield* Runtime.pageEnded(page)
      return yield* Effect.fail(rejected())
    })
    const call = Effect.fnUntraced(function*(this: LocatorImpl, document: Target.DocumentId, request: Engine.Request) {
      let gone = false
      const response = yield* Runtime.sendToDocument(
        this.owner.runtime,
        page,
        document,
        request,
        record.id,
        true,
        () => {
          gone = true
        }
      ).pipe(
        Effect.mapError((failure) =>
          failure._tag === "Deadline" ? failure : this.sendFailure(operation, failure, record)
        )
      )
      if (Option.isSome(response) && response.value._tag === "FillGuard") return response.value
      // A live document that gives no guard, its engine missing or its answer malformed, has no end to wait for
      return yield* (gone ? ended(document) : Effect.fail(rejected()))
    }).bind(this)
    const rejected = () =>
      this.error(
        operation,
        new Reason.BackendFailure({
          kind: "Rejected",
          method: "fill guard",
          hint: "The insertion guard could not confirm the native input"
        }),
        record.id,
        record.dispatch
      )
    let outcomes: ReadonlyArray<Extract<Engine.Response, { _tag: "FillGuard" }>> | undefined
    let remainingCleanup: ReadonlyArray<(typeof targets)[number]> | undefined
    const armed: Array<(typeof targets)[number]> = []
    const startedRemovals = new Map<
      (typeof targets)[number],
      Fiber.Fiber<Exit.Exit<void, Runtime.SendFailure>>
    >()
    // The guards' answers to the sent input: a deadline here says nothing of why the element was once not ready
    const disarm = Effect.forEach(documents, (document) => call(document, { op: "fillDisarm", guard })).pipe(
      Effect.mapError((failure) =>
        failure._tag === "Deadline" ? this.sendFailure(operation, failure, record) : failure
      ),
      Effect.tap((answers) =>
        Effect.sync(() => {
          outcomes = answers
        })
      )
    )
    const cleanupPreInput = Effect.fnUntraced(function*(
      this: LocatorImpl,
      armedTargets: ReadonlyArray<(typeof targets)[number]>,
      watches: ReadonlyArray<Fiber.Fiber<Extract<Engine.Response, { _tag: "FillGuard" }>, FillGuardFailure>>
    ) {
      for (const watch of watches) {
        yield* Fiber.interrupt(watch).pipe(Effect.forkIn(this.owner.runtime.model.scope, { startImmediately: true }))
      }
      const pending = new Set<(typeof targets)[number]>(armedTargets)
      remainingCleanup = [...pending]
      let navigated: Target.NavigableId | undefined
      const removals: Array<{
        readonly entry: (typeof targets)[number]
        readonly removal: Fiber.Fiber<Exit.Exit<void, Runtime.SendFailure>>
      }> = []
      for (const entry of armedTargets) {
        const removal = yield* Runtime.releaseInDocument(
          this.owner.runtime,
          entry.document,
          { op: "fillDisarm", guard },
          record.id
        ).pipe(
          Operation.detached,
          Effect.exit,
          Effect.forkIn(this.owner.runtime.model.scope, { startImmediately: true })
        )
        startedRemovals.set(entry, removal)
        if (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, entry.frame) !== undefined) {
          navigated ??= entry.frame
        } else {
          removals.push({ entry, removal })
        }
      }
      for (const { entry, removal } of removals) {
        const settled = yield* Effect.raceFirst(
          Effect.map(Fiber.join(removal), (exit) => ({ _tag: "Done" as const, exit })),
          Effect.as(Runtime.navigationPending(page, entry.frame), { _tag: "Navigating" as const })
        ).pipe(BrowserClock.until(record.budget.at))
        if (Option.isSome(settled)) {
          if (settled.value._tag === "Navigating") {
            navigated ??= entry.frame
          } else if (Exit.isSuccess(settled.value.exit)) {
            pending.delete(entry)
            remainingCleanup = [...pending]
          }
        }
      }
      if (pending.size === 0) {
        outcomes = []
      }
      return navigated ??
        (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined
          ? targetFrame
          : undefined)
    }).bind(this)
    // The browser answers for its own insertion or key alike whether it went in or a guard stopped it. Only the guards
    // know which, and the page may close before they are asked, so a wait sent before each is armed reports a block
    // from the input's own event
    const native = Option.isNone(Runtime.insertsInPage(this.owner.runtime, events))
    // What the target's guard watches that input for: the text it brings, or none for the Delete key
    const typed = events.find((event) => event._tag === "InsertText")?.text ?? ""
    return Effect.acquireUseRelease(
      Effect.void,
      () =>
        Effect.gen({ self: this }, function*() {
          if (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
            outcomes = []
            return { navigating: targetFrame } as const
          }
          const watches: Array<Fiber.Fiber<Extract<Engine.Response, { _tag: "FillGuard" }>, FillGuardFailure>> = []
          const guards: Array<Extract<Engine.Response, { _tag: "FillGuard" }>> = []
          for (const target of targets) {
            if (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
              yield* cleanupPreInput(armed, watches)
              return { navigating: targetFrame } as const
            }
            armed.push(target)
            if (native) {
              watches.push(
                yield* Effect.forkChild(call(target.document, { op: "fillWatch" }), { startImmediately: true })
              )
            }
            const reply = yield* Effect.raceFirst(
              Effect.map(
                call(target.document, {
                  op: "fillGuard",
                  steps: target.steps,
                  ancestor: target.ancestor,
                  ...(target.identity === undefined ? {} : { identity: target.identity }),
                  ...(native && !target.ancestor ? { text: typed } : {}),
                  guard,
                  ...target.shown
                }),
                (value) => ({ _tag: "Guard" as const, value })
              ),
              Effect.as(Runtime.navigationPending(page, targetFrame), { _tag: "Navigating" as const })
            )
            if (reply._tag === "Navigating") {
              yield* cleanupPreInput(armed, watches)
              return { navigating: targetFrame } as const
            }
            guards.push(reply.value)
          }
          // Input the browser dispatched was delivered unless a guard says it stopped it, though the page may have
          // canceled it. Where the page ends before the guards are asked, their waits say: one with no report was lost
          // with its document
          const stops = (guard: Extract<Engine.Response, { _tag: "FillGuard" }>) =>
            guard.blocked !== null || guard.unsafe
          // Outside Chromium, the Delete key is delivered only where the target's guard also saw it go in, by its `input`
          // or its release: a page its handler closed may have answered for the key before the guard could stop it
          const needsSeen = typed === "" && this.owner.runtime.model.adapter.info.protocol !== "cdp"
          const delivery = (answers: ReadonlyArray<Extract<Engine.Response, { _tag: "FillGuard" }>>) =>
            !answers.some(stops) && (!needsSeen || answers.at(-1)?.taken === true)
          const taken = disarm.pipe(
            Effect.map(delivery),
            Effect.catchIf(
              (failure) => native && Target.isTargetGone(failure),
              () =>
                Effect.forEach(watches, Fiber.await).pipe(
                  Effect.map((exits) =>
                    exits.every((exit) =>
                      Exit.isSuccess(exit)
                        ? !stops(exit.value)
                        : Option.exists(Exit.findErrorOption(exit), Target.isTargetGone)
                    ) && (!needsSeen || Option.exists(
                      Option.fromNullishOr(exits.at(-1)),
                      (exit) => Exit.isSuccess(exit) && exit.value.taken === true
                    ))
                  )
                )
            )
          )
          // Guards armed on iframes that no longer hold the hops' frames guard another frame: insert nothing
          if (
            guards.some((g) => g.held === false)
          ) {
            const navigated = yield* cleanupPreInput(armed, watches)
            if (navigated !== undefined) return { navigating: navigated } as const
            return { retry: { _tag: "NoMatch" } as Engine.NotReady }
          }
          const preBlocked = guards.find((g) => g.blocked !== null)?.blocked ?? null
          if (preBlocked !== null) {
            const navigated = yield* cleanupPreInput(armed, watches)
            if (navigated !== undefined) return { navigating: navigated } as const
            return { retry: { _tag: "PreparingFocus", from: preBlocked } as Engine.NotReady }
          }
          if (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
            yield* cleanupPreInput(armed, watches)
            return { navigating: targetFrame } as const
          }
          yield* send(events, [], false, taken)
          const answers = outcomes ?? (yield* disarm)
          const blocked = answers.find((guard) => guard.blocked !== null)?.blocked ?? null
          const failed = answers.some((guard) => guard.unsafe) ||
            (blocked !== null && answers.some((guard) => guard.accepted))
          // A page whose own handler closed it can answer before the browser reports its end. Once the input is
          // delivered, the fill is done. Otherwise the page's end settles the fill with TargetGone: where a guard stopped
          // it, and, for the Delete key on Firefox and stock WebKit, where the guard didn't see the deletion either
          if (answers.some((guard) => guard.closing === true) && (!delivered() || blocked !== null || failed)) {
            return yield* Runtime.pageEnded(page)
          }
          if (failed) {
            return yield* Effect.fail(this.error(
              operation,
              new Reason.BackendFailure({
                kind: "Rejected",
                method: "native insertion",
                hint: "Focus or selection changed; native input may already have changed the page"
              }),
              record.id,
              record.dispatch
            ))
          }
          if (blocked !== null) return { retry: { _tag: "PreparingFocus", from: blocked } as Engine.NotReady }
          // The guards stopped no event, and the input still changed nothing, as where the page turned design mode off
          if (answers.some((guard) => guard.nothing === true)) {
            return yield* Effect.fail(this.nothingEdited(operation, record, events))
          }
          return "done" as const
        }),
      () => {
        if (outcomes !== undefined) return Effect.void
        const cleanupTargets = remainingCleanup ?? armed
        if (cleanupTargets.length === 0) return Effect.void
        return Effect.gen({ self: this }, function*() {
          const cleanupId = record.id
          for (const entry of cleanupTargets) {
            const removal = startedRemovals.get(entry) ?? (yield* Runtime.releaseInDocument(
              this.owner.runtime,
              entry.document,
              { op: "fillDisarm", guard },
              cleanupId
            ).pipe(
              Operation.detached,
              Effect.exit,
              Effect.forkIn(this.owner.runtime.model.scope, { startImmediately: true })
            ))
            yield* this.trackInputGuardCleanup(operation, entry, removal, true)
          }
        })
      }
    )
  }

  /**
   * Registers an in-flight guard removal fiber on `page.inputGuard` while we still own `page.input`, closing the
   * permit whenever a child-only navigation is not holding that frame's removal (so subsequent input never runs
   * through a guard still being removed), while letting the caller return promptly. When `failOnError` is true
   * (native insertion fill guards), an unconfirmed cleanup failure permanently closes `page.input` with a warning.
   */
  private trackInputGuardCleanup(
    operation: string,
    entry: { readonly document: Target.DocumentId; readonly frame: Target.NavigableId },
    removal: Fiber.Fiber<unknown, unknown>,
    failOnError: boolean
  ): Effect.Effect<void> {
    const page = this.owner.page
    const guardState = page.inputGuard
    const failureCause = (polled: Exit.Exit<unknown, unknown>): Cause.Cause<unknown> | undefined => {
      if (!failOnError) return undefined
      const exit = Exit.isSuccess(polled) && Exit.isExit(polled.value) ? polled.value : polled
      return Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause) ? exit.cause : undefined
    }
    const failCleanup = (cause: Cause.Cause<unknown>) =>
      Effect.suspend(() => {
        guardState.broken = true
        return page.input.resize(0).pipe(
          Effect.andThen(Effect.logWarning(
            "Native insertion guard cleanup failed; page input remains blocked. Close this page before sending more input.",
            { pageId: page.id, cause }
          ))
        )
      })
    return Effect.gen({ self: this }, function*() {
      const polled = removal.pollUnsafe()
      if (polled !== undefined) {
        const cause = failureCause(polled)
        if (cause !== undefined) yield* failCleanup(cause)
        return
      }
      const childNavigationIs = (frame: Target.NavigableId, expected: boolean): Effect.Effect<void> =>
        page.state.changes.pipe(
          Stream.filter((state) => (Runtime.childPendingNavigation(state, page.id, frame) !== undefined) === expected),
          Stream.runHead,
          Effect.flatMap(Option.match({
            onNone: () => Effect.never,
            onSome: () => Effect.void
          }))
        )
      const item: Model.PendingInputGuard = {
        document: entry.document,
        frame: entry.frame,
        removal,
        failOnError,
        holding: false,
        done: false
      }
      // Close the permit while we still own it unless only a child-frame navigation holds removal.
      // Taking it again in the cleanup fiber would queue behind already waiting input, which must not run
      // through the guard we are removing.
      if (Runtime.childPendingNavigation(page.state.getUnsafe(), page.id, entry.frame) === undefined) {
        item.holding = true
        guardState.holds++
        yield* page.input.resize(0)
      }
      guardState.pending.add(item)
      const acquireHold = Effect.suspend(() => {
        if (item.holding) return Effect.void
        item.holding = true
        guardState.holds++
        return page.input.resize(0)
      })
      const releaseHold = Effect.suspend(() => {
        if (!item.holding) return Effect.void
        item.holding = false
        guardState.holds--
        return guardState.holds === 0 && !guardState.broken ? page.input.resize(1) : Effect.void
      })
      const releaseHoldWhileChildNavigating = Effect.suspend(() => {
        if (
          !item.holding ||
          Runtime.childPendingNavigation(page.state.getUnsafe(), page.id, item.frame) === undefined
        ) {
          return Effect.void
        }
        item.holding = false
        guardState.holds--
        return guardState.holds === 0 && !guardState.broken ? page.input.resize(1) : Effect.void
      })
      yield* Effect.gen(function*() {
        while (true) {
          const childNavigating =
            Runtime.childPendingNavigation(page.state.getUnsafe(), page.id, item.frame) !== undefined
          if (!childNavigating) {
            yield* acquireHold
            const settled = item.frame === page.id
              ? yield* Effect.map(Fiber.await(item.removal), (exit) => ({ _tag: "Done" as const, exit }))
              : yield* Effect.raceFirst(
                Effect.map(Fiber.await(item.removal), (exit) => ({ _tag: "Done" as const, exit })),
                Effect.as(childNavigationIs(item.frame, true), { _tag: "ChildNavigating" as const })
              )
            if (settled._tag === "Done") {
              item.done = true
              guardState.pending.delete(item)
              const cause = failureCause(settled.exit)
              if (cause !== undefined) yield* failCleanup(cause)
              yield* releaseHold
              return
            }
            yield* releaseHoldWhileChildNavigating
            continue
          }
          yield* releaseHoldWhileChildNavigating
          const settled = yield* Effect.raceFirst(
            Effect.map(Fiber.await(item.removal), (exit) => ({ _tag: "Done" as const, exit })),
            Effect.as(childNavigationIs(item.frame, false), { _tag: "ChildNavigationCleared" as const })
          )
          if (settled._tag === "Done") {
            item.done = true
            guardState.pending.delete(item)
            const cause = failureCause(settled.exit)
            if (cause !== undefined) yield* failCleanup(cause)
            yield* releaseHold
            return
          }
        }
      }).pipe(
        Operation.named(`${operation}.guardCleanup`, { attributes: { "browser.page.id": page.id } }),
        Operation.detached,
        // The interrupted caller returns promptly, including when a dialog holds the browser command.
        Effect.forkIn(this.owner.runtime.model.scope, { startImmediately: true })
      )
    })
  }

  /**
   * Removes the guard an action armed in the target document, the one `guard` names, and reports whether it stopped
   * the gesture (`blocked`) and whether it decided (`decided`). A gone document or failed
   * request reads as `{ blocked: null, decided: false }`, which doesn't fail the action: a gesture can arrive and
   * show the guard nothing, as on the browser's own media controls or behind a listener the page registered first.
   */
  private disarm(
    document: Target.DocumentId,
    guard: string,
    id: Diagnostics.OperationId
  ): Effect.Effect<{ readonly blocked: string | null; readonly decided: boolean; readonly gone: boolean }> {
    return Runtime.sendToDocument(this.owner.runtime, this.owner.page, document, { op: "disarm", guard }, id).pipe(
      Effect.option,
      // No guard reported a block: none in the document, a document that is gone, or a failed request all read as
      // undecided/unblocked, as a guard that never saw an event does
      Effect.map((response) =>
        Option.isSome(response) && Option.isSome(response.value) && response.value.value._tag === "Guarded"
          ? {
            blocked: response.value.value.blocked,
            decided: response.value.value.decided === true || response.value.value.blocked !== null,
            gone: false
          }
          : { blocked: null, decided: false, gone: true }
      )
    )
  }

  /**
   * Where the verdict of the guard or fill watch a round arms arrives, for an action that sends input on a backend
   * that sends verdicts, a pointer's when guarded and a fill's when its field may be watched (`watches`); `None`
   * otherwise. Allocated under
   * `page.input` with the attempt's monotonic `seq` so its token matches `${page.id}:${seq}`. The action forgets it
   * once its attempt is over.
   */
  private verdict(action: Engine.Action, apply: boolean, seq: number) {
    const model = this.owner.runtime.model
    const binding = model.adapter.guardVerdicts
    const armed = (action._tag === "Point" && action.guard) || this.watches(action)
    if (!apply || binding === undefined || !armed) return Effect.succeedNone
    const token = `${this.owner.page.id}:${seq}`
    return Effect.map(
      model.guardVerdict(token),
      (decided) => Option.some({ request: { binding, token }, decided, forget: model.forgetGuard(token) })
    )
  }

  /**
   * Whether an action's field is watched. A native insertion answers nothing of where its text went, and the key an
   * empty fill presses, on every backend, nothing of whether it deleted anything. The round keeps no watch on a field
   * that already holds the value.
   */
  private watches(action: Engine.Action) {
    return action._tag === "Fill" &&
      (action.value === "" || this.owner.runtime.model.adapter.textInsertion === "native")
  }

  /**
   * Removes the guard `guard` armed in the target document and any lightweight stray-document guards armed in other
   * documents of the page, once the gesture is sent: returns the element that stopped the gesture, if one did, or
   * `None`. Target disarm (with Chromium's `GuardDecided` binding authoritative once resolved) and stray disarms run in
   * parallel. Where the backend's answers are better asked for in turn ({@link takingTurns}), the removals are sent one
   * after another instead, the target's first, all of them registered at once: Firefox answers two removals sent
   * together back to back, and the second answer waits about 40 ms. A document can then end before its removal is sent,
   * so what its guard reported as it saw it (`reported`) counts too. What the target's guard reported that it decided,
   * as its document ended, stands in for its removal's answer only where that settled with none, the document gone;
   * with no report either, a gesture another document stopped is sent again. Every
   * non-navigating stray document's disarm settles before releasing `page.input` (and any still in flight on
   * interruption are held via `page.inputGuard`), while navigating ones finish detached in `model.scope`.
   * Verdict precedence: if a witness saw a press, return `None`, whatever any guard stopped; else if the target guard
   * blocked, retry; else if the target guard decided (accepted the start of a press or a click, e.g. click 1 of
   * `dblclick` or a `tap` whose handler removed its iframe), return `None`; else retry if any stray document reported a
   * block (without waiting on the target's disarm if `sourceFrame` has or starts a pending navigation, except where the
   * guards report and the gesture sent two or more `presses`: a press that was stopped can then follow one the target
   * accepted), also where the target's document is gone and reported nothing. No decision and no block returns `None`:
   * the guards survive `document.open()`, and the events they still don't see, on the browser's own media controls or
   * behind a page's earlier listener, may have arrived.
   */
  private disarmSent(
    document: Target.DocumentId,
    sourceFrame: Target.NavigableId,
    guard: string,
    id: Diagnostics.OperationId,
    presses: number,
    decided: Deferred.Deferred<string | null> | undefined,
    takeArmed: () => {
      readonly doc: Target.DocumentId | undefined
      readonly others: ReadonlyArray<{ readonly frame: Target.NavigableId; readonly document: Target.DocumentId }>
    },
    startStrayDisarm: (
      other: { readonly frame: Target.NavigableId; readonly document: Target.DocumentId },
      inTurn: InTurn
    ) => Effect.Effect<Fiber.Fiber<Option.Option<Runtime.StrayVerdict>>>,
    onTargetDisarmed?: () => void,
    /** What the guards have reported as they saw it, where they do (`Adapter.guardReports`). */
    reported: ReadonlyArray<string> = [],
    /** The target's frame detached under the gesture, so a guard that decided nothing may still have been pressed. */
    frameEnded?: Adapter.FrameEnded | undefined
  ): Effect.Effect<Option.Option<string | typeof pressUnknown>> {
    return Effect.gen({ self: this }, function*() {
      const started = yield* Effect.uninterruptible(
        Effect.gen({ self: this }, function*() {
          const { doc, others } = takeArmed()
          const targetDoc = doc ?? document
          if (decided === undefined && others.length === 0) {
            return { _tag: "Direct" as const, targetDoc }
          }
          // Removals that take turns are slower, so the source frame's navigation is watched from their start: one that
          // has ended by the time the target's answer is waited for still ends that wait
          const navigating = Runtime.navigationPending(this.owner.page, sourceFrame)
          const sourceNavigating = this.owner.runtime.model.adapter.answersInTurn === true
            ? Fiber.join(yield* Effect.forkChild(navigating, { startImmediately: true }))
            : navigating
          const inTurn = yield* takingTurns(this.owner.runtime, this.owner.page)
          const targetRemoval = yield* inTurn(sourceFrame, this.disarm(targetDoc, guard, id)).pipe(
            Operation.detached,
            Effect.forkIn(this.owner.runtime.model.scope, { startImmediately: true })
          )
          const strayRemovals = yield* Effect.forEach(
            others,
            (other) => Effect.map(startStrayDisarm(other, inTurn), (removal) => ({ other, removal }))
          )
          return { _tag: "Concurrent" as const, targetRemoval, strayRemovals, sourceNavigating }
        })
      )
      type TargetVerdict = { readonly blocked: string | null; readonly decided: boolean; readonly gone: boolean }
      /** What the target's guard reported that it decided, which stands in for a removal that gave no answer. */
      const targetReported = (): TargetVerdict | undefined => {
        for (const saw of reported) {
          const said = Runtime.reportedTargetVerdict(saw)
          if (Option.isSome(said)) return { blocked: said.value.blocked, decided: true, gone: true }
        }
        return undefined
      }
      const orReported = (verdict: TargetVerdict): TargetVerdict => verdict.gone ? targetReported() ?? verdict : verdict
      /**
       * The answer the target's verdict gives where no other document stopped a press: what stopped the gesture, or,
       * where the target's frame detached before its guard decided, that nothing was pressed there or that whether
       * anything was is unknown.
       */
      const answerOf = (verdict: TargetVerdict): Option.Option<string | typeof pressUnknown> =>
        frameEnded === undefined || verdict.blocked !== null || verdict.decided
          ? Option.fromNullishOr(verdict.blocked)
          : Option.some(
            frameEnded.presses === 0
              ? "a page or iframe that started navigating, or an iframe that was removed"
              : pressUnknown
          )
      if (started._tag === "Direct") {
        const target = yield* this.disarm(started.targetDoc, guard, id).pipe(
          Effect.tap(() => Effect.sync(() => onTargetDisarmed?.()))
        )
        return answerOf(orReported(target))
      }
      const fromEvent = (blocked: string | null): TargetVerdict => ({ blocked, decided: true, gone: false })
      const settledDecided = (): Effect.Effect<TargetVerdict | undefined> =>
        decided !== undefined && Deferred.isDoneUnsafe(decided)
          ? Effect.map(Deferred.await(decided), fromEvent)
          : Effect.succeed(undefined)
      const awaitTarget: Effect.Effect<TargetVerdict> = decided === undefined
        ? Effect.map(Fiber.join(started.targetRemoval), orReported)
        : Effect.gen(function*() {
          // Chromium's GuardDecided binding is authoritative once resolved, even if target removal is
          // inconclusive because the gesture itself removed or replaced the target frame.
          const immediate = yield* settledDecided()
          if (immediate !== undefined) return immediate
          const first = yield* Effect.raceFirst(
            Effect.map(Deferred.await(decided), fromEvent),
            Fiber.join(started.targetRemoval)
          )
          if (first.blocked !== null || first.decided) return first
          return (yield* settledDecided()) ?? first
        })
      if (started.strayRemovals.length === 0) {
        const target = yield* awaitTarget
        return answerOf(target)
      }
      // Run target disarm wait and all stray disarms in parallel; await every non-navigating stray disarm
      // (racing navigationPending and promptBlocked) before releasing page.input.
      const targetFiber = yield* Effect.forkChild(awaitTarget, { startImmediately: true })
      const strayResults = yield* Effect.raceFirst(
        Effect.forEach(
          started.strayRemovals,
          ({ other, removal }) => {
            if (
              Runtime.pendingNavigation(this.owner.page.state.getUnsafe(), this.owner.page.id, other.frame) !==
              undefined
            ) {
              return Effect.succeedNone
            }
            return Effect.raceFirst(
              Fiber.join(removal),
              Runtime.navigationPending(this.owner.page, other.frame).pipe(
                Effect.as(Option.none<Runtime.StrayVerdict>())
              )
            )
          },
          { concurrency: "unbounded" }
        ),
        Runtime.promptBlocked(this.owner.page).pipe(
          Effect.catch(() => Effect.succeed([] as ReadonlyArray<Option.Option<Runtime.StrayVerdict>>))
        )
      )
      let strayBlocked: string | undefined
      // A press a witness saw is one the target accepted: it isn't sent again, whatever stopped another
      let landed = false
      // A document that ended first answers no removal, so what it reported counts too
      for (const result of [...strayResults, ...reported.map(Runtime.reportedStrayVerdict)]) {
        if (Option.isNone(result)) continue
        if (result.value._tag === "Landed") landed = true
        else strayBlocked ??= result.value.by
      }
      if (strayBlocked === undefined) {
        const immediate = yield* settledDecided()
        if (immediate !== undefined) {
          if (targetFiber.pollUnsafe() === undefined) yield* Fiber.interrupt(targetFiber)
          return landed ? Option.none() : Option.fromNullishOr(immediate.blocked)
        }
        const joined = yield* Fiber.join(targetFiber)
        const target = joined.blocked !== null || joined.decided
          ? joined
          : (yield* settledDecided()) ?? joined
        return landed ? Option.none() : answerOf(target)
      }
      // A stray document stopped a gesture start. Still check the target verdict when available (so an accepted
      // tap whose handler removed its iframe, or click 1 of dblclick, never retries), unless sourceFrame has or
      // starts a pending navigation.
      let target = yield* settledDecided()
      if (target === undefined) {
        const polled = targetFiber.pollUnsafe()
        if (polled !== undefined && Exit.isSuccess(polled)) {
          target = polled.value.blocked !== null || polled.value.decided
            ? polled.value
            : (yield* settledDecided()) ?? polled.value
        } else if (presses > 1 && this.owner.runtime.model.adapter.guardReports !== undefined) {
          // A press that was stopped can follow one the target accepted. A navigating document still answers the
          // removal, and one that ends first reports, so a pending navigation doesn't end the wait
          target = yield* Fiber.join(targetFiber)
        } else if (
          Runtime.pendingNavigation(this.owner.page.state.getUnsafe(), this.owner.page.id, sourceFrame) === undefined
        ) {
          const settled = yield* Effect.raceFirst(
            Effect.map(Fiber.join(targetFiber), (verdict) => ({ _tag: "Target" as const, verdict })),
            Effect.as(started.sourceNavigating, { _tag: "Navigating" as const })
          )
          if (settled._tag === "Target") {
            target = settled.verdict.blocked !== null || settled.verdict.decided
              ? settled.verdict
              : (yield* settledDecided()) ?? settled.verdict
          }
        }
      }
      if (targetFiber.pollUnsafe() === undefined) yield* Fiber.interrupt(targetFiber)
      if (landed) return Option.none()
      if (target !== undefined && target.blocked !== null) return Option.some(target.blocked)
      if (target !== undefined && target.decided) return Option.none()
      // A stopped press accounts for one the detached frame was written, and no more
      return Option.some(frameEnded !== undefined && frameEnded.presses > 1 ? pressUnknown : strayBlocked)
    })
  }

  /**
   * An action point in a frame, in the page's viewport: mapped through each iframe's
   * place, innermost first, each iframe scrolled into view in its parent when the checks ask for the viewport, and,
   * when they ask for the pointer, the iframe hit at the point in its parent; with the map from each frame's viewport to
   * the page's, outermost first. `NotReady` when one isn't.
   */
  translate(
    routed: Runtime.Routed,
    point: { readonly x: number; readonly y: number },
    checks: {
      readonly visible: boolean
      readonly notInert: boolean
      readonly inViewport: boolean
      readonly receivesPointer: boolean
      readonly rendered?: boolean
    },
    id: Diagnostics.OperationId,
    /** Each iframe's box as the round's samples saw it hold still, by hop: one that left it isn't ready. */
    seen?: ReadonlyArray<Runtime.FrameBox>,
    /** The token the round's first readings watched the iframes under, collected here. */
    watch?: string
  ): Effect.Effect<
    | {
      readonly _tag: "Point"
      readonly point: { x: number; y: number }
      readonly path: Adapter.InputFrame["path"]
      /** Given `watch`, each iframe's box as it held still. */
      readonly seen?: ReadonlyArray<Runtime.FrameBox>
    }
    | { readonly _tag: "NotReady"; readonly reason: Engine.NotReady }
    | { readonly _tag: "Unsettled" }
    | { readonly _tag: "Navigating"; readonly frame: Target.NavigableId },
    Runtime.SendFailure
  > {
    const runtime = this.owner.runtime
    const page = this.owner.page
    const targetFrame = routed.hops.at(-1)?.frame ?? page.id
    return Effect.gen(function*() {
      let at = { ...point }
      // The map from each frame's viewport to its parent's, by hop
      const planes: Array<Matrix.Matrix> = []
      const boxes: Array<Runtime.FrameBox> = []
      // Why the hop that missed, or is inert, isn't ready, and the outermost reason an iframe is inert. One that turned
      // inert since the round answers as inert, not as covered, and a document inside an inert iframe is hit by
      // nothing, so from there on the iframes further out are asked only whether they are the same and inert
      let missed: Engine.NotReady | undefined
      let inert: Engine.NotReady | undefined
      for (const [index, hop] of [...routed.hops.entries()].reverse()) {
        if (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
          return { _tag: "Navigating", frame: targetFrame } as const
        }
        // The cap of the request answered last: each is capped by the time left when it is sent
        let cap = 0
        const answer = yield* Effect.raceFirst(
          Effect.map(
            Runtime.readFrame(
              runtime,
              routed,
              index,
              {
                op: "frame",
                steps: hop.steps,
                scroll: missed === undefined && checks.inViewport,
                visible: checks.visible,
                point: missed === undefined && checks.receivesPointer ? at : null,
                identity: hop.identity,
                ...(seen === undefined ? {} : { seen: seen[index]! }),
                ...(watch === undefined ? {} : { collect: watch }),
                ...(checks.notInert ? { inert: true } : {}),
                ...Runtime.shownAt(routed.hops, index)
              },
              id,
              (request) =>
                Effect.flatMap(Operation.record, (record) => {
                  cap = Runtime.roundCap(record.left())
                  return Runtime.sendToDocument(runtime, page, hop.document, { ...request, cap }, id)
                })
            ),
            (value) => ({ _tag: "Answer" as const, value })
          ),
          Effect.as(Runtime.navigationPending(page, targetFrame), { _tag: "Navigating" as const })
        )
        if (answer._tag === "Navigating") return { _tag: "Navigating", frame: targetFrame } as const
        const { response, unmappable } = answer.value
        if (Option.isSome(response) && response.value._tag === "NoMatch") {
          return { _tag: "NotReady", reason: { _tag: "NoMatch" } } as const
        }
        // The geometry is the hop's iframe's only while the steps find the iframe that holds its frame. Any other
        // answer says nothing is missing: the next round routes again, and answers for what it finds
        if (Option.isNone(response) || response.value._tag !== "Frame" || response.value.held !== true) {
          return { _tag: "Unsettled" } as const
        }
        const frame = response.value
        inert = frame.inert ?? inert
        if (missed !== undefined) continue
        if (frame.shown === "boxless" || (checks.visible && frame.shown === "hidden")) {
          return { _tag: "NotReady", reason: { _tag: "NotVisible" } } as const
        }
        // An iframe just scrolled into view, moved while its plane was read, or that can't be mapped yet is read again
        // by the next round
        const reason = frame.inert ?? (frame.scrolled
          ? { _tag: "OutsideViewport" } as const
          : frame.unrendered === true
          ? Runtime.rendersNone(checks.rendered === true, frame.blank, cap)
            ? { _tag: "NoRenderingOpportunity" } as const
            : undefined
          : frame.moved === undefined
          ? frame.covered
          : { _tag: "NotStable", frame: frame.moved } as const)
        const { matrix } = frame
        // Too few rendering updates, with nothing to say about it
        if (reason === undefined) return { _tag: "Unsettled" } as const
        if (reason !== null || matrix === null) {
          const why = reason ?? unmappable ?? { _tag: "NotStable" } as const
          if (!checks.notInert) return { _tag: "NotReady", reason: why } as const
          missed = why
          continue
        }
        at = Matrix.project(matrix, at)
        planes[index] = matrix
        if (frame.box !== undefined) boxes[index] = { ...frame.box, identity: hop.identity }
      }
      if (missed !== undefined) return { _tag: "NotReady", reason: inert ?? missed } as const
      const path: Array<Adapter.InputFrame["path"][number]> = []
      for (const [index, hop] of routed.hops.entries()) {
        const outer = path.at(-1)?.matrix ?? Matrix.translation(0, 0)
        path.push({ frame: hop.frame, matrix: Matrix.compose(outer, planes[index]!) })
      }
      return { _tag: "Point", point: at, path, ...(watch === undefined ? {} : { seen: boxes }) } as const
    })
  }

  /**
   * Whether each document on the way to a frame's element has the focus on the iframe that leads to the next, outermost
   * first: `"moved"` when an iframe moved, so the action routes again, `{ _tag: "Navigating", frame }` when a
   * cross-document navigation is pending in the target frame or an ancestor, and `WrongElement` when another element
   * has the focus, since input would reach it instead. With `orNothing`, a document where no element in particular has
   * the focus passes too. One round per frame.
   */
  private framesFocused(
    operation: string,
    routed: Runtime.Routed,
    orNothing: boolean,
    record: Operation.Record,
    id: Diagnostics.OperationId
  ) {
    const page = this.owner.page
    const targetFrame = routed.hops.at(-1)?.frame ?? page.id
    return Effect.gen({ self: this }, function*() {
      for (const [index, hop] of routed.hops.entries()) {
        if (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
          return { _tag: "Navigating", frame: targetFrame } as const
        }
        const answer = yield* Effect.raceFirst(
          Effect.map(
            Runtime.sendToDocument(this.owner.runtime, page, hop.document, {
              op: "frameFocus",
              steps: hop.steps,
              identity: hop.identity,
              orNothing,
              ...Runtime.shownAt(routed.hops, index)
            }, id).pipe(
              Effect.mapError((failure) =>
                failure._tag === "Deadline" ? failure : this.sendFailure(operation, failure, record)
              )
            ),
            (value) => ({ _tag: "Answer" as const, value })
          ),
          Effect.as(Runtime.navigationPending(page, targetFrame), { _tag: "Navigating" as const })
        )
        if (answer._tag === "Navigating") return { _tag: "Navigating", frame: targetFrame } as const
        if (Option.isNone(answer.value) || answer.value.value._tag !== "FrameFocus" || !answer.value.value.held) {
          return "moved" as const
        }
        const active = answer.value.value.active
        if (active !== null) {
          return yield* Effect.fail(this.final(operation, {
            _tag: "WrongElement",
            expected: "the focus on the element",
            element: active,
            hint: `${active} has the focus in a document that holds the element's frame, so input would reach it ` +
              "instead; nothing was sent"
          }, id))
        }
      }
      return "focused" as const
    })
  }

  /**
   * An action: rounds of checks in the page at each frame until they pass, then the page's
   * input permit, the checks once more with the action's part done in the page, and `perform`, which sends the
   * input once. `perform` may ask for another round, only when a guard proved the page never saw the input. In a
   * frame, each round's point is translated into the page's viewport (`translate`), and input names the frame.
   * It succeeds with what `extra.result` reads from the `Ready` answer of the round it performed on, or nothing.
   * A timeout once the input may have reached the page has one hint, whichever wait ends at the deadline: what
   * `perform` said its input may have done (`io.unconfirmed`), or, where it said nothing, that the input was sent.
   */
  private act<A = void>(
    operation: string,
    options: Locator.ActionOptions | undefined,
    defaults: CheckSet,
    action: Engine.Action,
    perform: (
      ready: Extract<Engine.Response, { _tag: "Ready" }>,
      io: {
        /**
         * Sends input to the page, into the frame the element is in, and any other frames its points land in.
         * `more` says `perform` sends more input after it.
         */
        readonly send: (
          events: ReadonlyArray<Adapter.InputEvent>,
          lands?: ReadonlyArray<Target.NavigableId>,
          more?: boolean
        ) => Effect.Effect<void, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>
        /** The frame holding the routed source element for this attempt. */
        readonly sourceFrame: Target.NavigableId
        /** The element's action point in the viewport of its own document. */
        readonly local: { readonly x: number; readonly y: number } | null
        /**
         * Arms lightweight stray-document guards in every other live, non-navigating document on the page right before
         * sending a guarded pointer gesture, aborting and retrying if the source frame or `destinationFrame` (for
         * `dragTo`) has or starts a pending navigation; no-op on single-document pages. The frames the target shows
         * where the gesture starts get a witness instead, which stops nothing.
         */
        readonly armOthers: (
          destinationFrame?: Target.NavigableId
        ) => Effect.Effect<
          "armed" | { readonly navigating: Target.NavigableId },
          Locator.LocatorError | Target.TargetGone | Deadline.Timeout
        >
        /**
         * Starts detached removal of the target and stray guards the round armed before releasing the input permit or
         * switching paths, awaiting non-navigating documents while no prompt blocks the page.
         */
        readonly disarm: Effect.Effect<void>
        /** The attempt this input belongs to, which any further check of the action's shares. */
        readonly attempt: object
        /**
         * Removes the guard the round armed once the gesture is sent: what stopped the gesture, if anything did,
         * taking the guard's verdict event if it arrives before the removal's reply. Takes how many presses the gesture
         * sent.
         */
        readonly disarmSent: (presses: number) => Effect.Effect<Option.Option<string>, Locator.LocatorError>
        /**
         * Says what the input `perform` sends from here may have done, the hint of the action's timeout while it may
         * have reached the page, and returns that timeout, for `perform`'s own waits at the deadline to fail with.
         */
        readonly unconfirmed: (hint: string) => () => Deadline.Timeout
        /**
         * Sends a fill's text or Delete key, failing when none of the text went in or nothing was deleted, where the
         * round left a watch on the field.
         */
        readonly sendFill: (
          events: ReadonlyArray<Adapter.InputEvent>
        ) => Effect.Effect<void, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>
        /** Sends a fill's input with a guard on its target, which stops it when the focus or selection left. */
        readonly guardFill: (
          events: ReadonlyArray<Adapter.InputEvent>
        ) => Effect.Effect<
          "done" | { readonly retry: Engine.NotReady } | { readonly navigating: Target.NavigableId },
          Locator.LocatorError | Target.TargetGone | Deadline.Timeout | DeadlineFailure
        >
      },
      record: Operation.Record
    ) => Effect.Effect<
      "done" | { readonly retry: Engine.NotReady } | { readonly navigating: Target.NavigableId },
      Locator.LocatorError | Target.TargetGone | Deadline.Timeout | DeadlineFailure
    >,
    extra: {
      readonly redacted?: boolean
      readonly attributes?: Readonly<Record<string, unknown>> | undefined
      readonly result?: (ready: Extract<Engine.Response, { _tag: "Ready" }>) => A
      /**
       * A further check of the attempt, after the target's last check and before a trial stops or `perform` runs, as
       * of a drag's destination: what isn't ready is retried with the reasons it saw.
       */
      readonly checkAlso?:
        | ((io: {
          readonly attempt: object
          readonly sourceFrame: Target.NavigableId
        }) => Effect.Effect<
          | "ready"
          | { readonly retry: ReadonlyArray<Engine.NotReady> }
          | { readonly navigating: Target.NavigableId },
          Locator.LocatorError | Target.TargetGone | Deadline.Timeout | DeadlineFailure
        >)
        | undefined
    } = {}
  ) {
    const owner = this.owner
    return Effect.gen({ self: this }, function*() {
      yield* Access.check(owner.grant)
      const record = yield* Operation.record
      const id = record.id
      const budget = record.budget
      const input = Runtime.inputInFlight()
      const checks = checksFor(defaults, options?.checks)
      const reuseStability = checks.stable > 0
      const emulatesFocus = yield* Filters.supported(owner.runtime, "emulation.focus")
      // These actions happen in the round that applies them: once it is sent, the action may have happened, and
      // its answer says whether it did
      const inRound = Engine.appliesInRound(action)
      // Where the cycle of scroll alignments for a covered target stands, carried from round to round
      let alignment: number | undefined
      // What the attempt's last round sampled of a target that hasn't held still yet, for its next one to go on from.
      // The check under the input permit neither takes it nor leaves it: it goes by its own token or fresh samples
      let samples: Engine.StabilitySamples | undefined
      // The attempt the rounds belong to: one ends when its last check isn't ready, and the next runs the page's
      // `noWaitAfter` locator handlers again
      let attempt = {}
      const round = (
        cap: number,
        apply: boolean,
        stability?: string,
        final = false,
        sample = false,
        verdict?: { readonly binding: string; readonly token: string },
        guardId: string = id,
        // What the guard this round arms names itself by when it reports (`Adapter.guardReports`)
        reportAs?: string,
        held?: Runtime.FrameEvidence
      ) => {
        const handlerRuns = record.handlerRuns
        const call = Effect.suspend(() => {
          return owner.page.execution.action(
            owner.runtime,
            owner.page,
            {
              op: "act",
              steps: this.steps,
              checks,
              cap,
              // The guard a round arms takes an id unique to this attempt, so only this attempt's removal takes it down
              action: action._tag === "Point" && action.guard
                ? {
                  ...action,
                  guardId,
                  ...(verdict === undefined ? {} : { verdict }),
                  ...(reportAs === undefined ? {} : { reportAs })
                }
                : apply && action._tag === "Fill" && this.watches(action)
                ? {
                  ...action,
                  watch: { token: guardId, ...(verdict === undefined ? {} : { binding: verdict.binding }) }
                }
                : action,
              apply,
              ...(sample ? { sample: true } : {}),
              ...(stability === undefined ? {} : { stability }),
              ...(alignment === undefined ? {} : { alignment }),
              ...(samples === undefined || final ? {} : { samples })
            },
            id,
            budget.at,
            final,
            attempt,
            held
          )
        }).pipe(
          Effect.tap((answer) =>
            Effect.sync(() => {
              // A handler that ran in the round may have moved the page, however the round then ended
              if (record.handlerRuns !== handlerRuns) samples = undefined
              if (apply && inRound) {
                // A native fill's Ready response confirms only preparation; its input is still unsent.
                // Until this response arrives, the applying round may itself have changed the value.
                if (
                  !("_tag" in answer) && answer.response._tag === "Ready" &&
                  (action._tag !== "Fill" || answer.response.fill === "set")
                ) record.markConfirmed()
                else record.markNotSent()
              }
            })
          ),
          Effect.tapError((failure) =>
            Effect.sync(() => {
              if (
                apply && inRound && failure._tag === "Reason" && failure.reason._tag === "BackendFailure" &&
                Protocol.isProtocolError(failure.reason.cause) && failure.reason.cause.reason._tag === "Rejected"
              ) {
                record.markConfirmed("rejected")
              }
            })
          ),
          Effect.mapError((failure) =>
            failure._tag === "Deadline"
              ? failure
              : this.sendFailure(operation, failure, record)
          )
        )
        // The page's end waits for the answer of the round that applies the action, which Firefox sends after it. An
        // action with a result fails with its page, so it doesn't wait
        return apply && inRound && extra.result === undefined ? input.during(call) : call
      }
      // What the input sent in this round may have done, as `perform` says it (`io.unconfirmed`)
      let unconfirmed = sentInput
      // The record's phase says where the action stopped; the hint says why, from what it saw
      const hint = (noDocument?: string, pendingNavigation = false): Operation.TimeoutHint => {
        // Input that may have reached the page: a timeout after it can't say the action didn't happen. The action's
        // wait and `perform`'s own end at one deadline, in either order, so both give the same hint
        if (record.dispatch._tag === "MayHaveBeenSent") return Option.some(unconfirmed)
        if (pendingNavigation && noDocument !== undefined) return Option.some(noDocument)
        if (record.pendingNavigation !== undefined) return Option.some(record.pendingNavigation)
        if (record.handlerHint !== undefined) return record.handlerHint
        const reasons = record.history.map((each) => each.value as Engine.NotReady)
        const last = reasons.at(-1)
        // A page that rendered no frame in some rounds and one in others renders too seldom to tell the element
        // is still: what moved is the page's frame rate, which page.activate mends (QUIRKS.md, Q19 and Q71)
        const starved = last?._tag === "NotStable" && reasons.some((reason) => reason._tag === "NoRenderingOpportunity")
        return Option.map(
          Option.fromNullishOr(starved ? { _tag: "NoRenderingOpportunity" } as const : last),
          (reason) => explain(reason, checks.stable, emulatesFocus)
        ).pipe(Option.orElse(() => Option.fromUndefinedOr(noDocument)))
      }
      const timedOut = (failure?: Extract<Runtime.SendFailure, { readonly _tag: "Deadline" }>) => {
        const timeout = record.timeout(hint(failure?.hint, failure?.pendingNavigation === true))
        return record.dispatch._tag !== "MayHaveBeenSent" &&
            (failure?.pendingNavigation === true || record.pendingNavigation !== undefined)
          ? Operation.markPendingNavigationTimeout(timeout)
          : timeout
      }
      const notReady = (reason: Engine.NotReady) => {
        record.observe(reason)
        return Option.none<Ready>()
      }
      // A frame whose cross-document navigation started during ancestor-hop work (`translate` or `framesFocused`):
      // waited on at the top of `attempts` once any input permit has been released
      let navigatingFrame: Target.NavigableId | undefined
      /** A round's answer: ready, with its point in the page's viewport, or not yet. */
      const settle = (answer: Runtime.Answer | { readonly _tag: "Restart" } | Runtime.Navigating) =>
        Effect.gen({ self: this }, function*() {
          if ("_tag" in answer) {
            if (answer._tag === "Navigating") navigatingFrame = answer.frame
            return Option.none<Ready>()
          }
          const response = answer.response
          switch (response._tag) {
            case "Strict":
              return yield* Effect.fail(this.strict(operation, response, id))
            case "InvalidSelector":
              return yield* Effect.fail(this.invalidSelector(operation, response, id))
            case "Final":
              return yield* Effect.fail(this.final(operation, response.final, id))
            case "NotReady":
              if (response.alignment !== undefined) alignment = response.alignment
              // A round that checked nothing and sampled nothing leaves the count as it was
              if (response.samples !== undefined || response.checked) samples = response.samples
              for (const reason of response.history) record.observe(reason)
              // A round cut short before it checked anything adds nothing to what was seen
              return response.checked ? notReady(response.reason) : Option.none<Ready>()
            case "Ready": {
              samples = undefined
              if (answer.routed.hops.length === 0 || response.point === null) {
                return Option.some<Ready>({
                  response,
                  routed: answer.routed,
                  seen: answer.seen,
                  path: [],
                  local: response.point
                })
              }
              const points = checks.receivesPointer && action._tag === "Point" && action.position === null &&
                  response.candidates !== undefined && response.candidates.length > 0
                ? response.candidates
                : [response.point]
              let covered: Engine.NotReady | undefined
              for (const point of points) {
                const translated = yield* this.translate(answer.routed, point, checks, id, answer.seen, answer.watch)
                  .pipe(
                    Effect.mapError((failure) =>
                      failure._tag === "Deadline" ? failure : this.sendFailure(operation, failure, record)
                    )
                  )
                if (translated._tag === "Navigating") {
                  navigatingFrame = translated.frame
                  return Option.none<Ready>()
                }
                if (translated._tag === "Unsettled") return Option.none<Ready>()
                if (translated._tag === "NotReady") {
                  const { reason } = translated
                  // A parent's miss, covered or out of view with the inViewport check off, leaves the next candidate
                  if (reason._tag !== "Covered" && !(reason._tag === "OutsideViewport" && reason.unscrolled === true)) {
                    return notReady(reason)
                  }
                  covered ??= reason
                  continue
                }
                return Option.some<Ready>({
                  response: { ...response, point: translated.point },
                  routed: answer.routed,
                  seen: translated.seen ?? answer.seen,
                  path: translated.path,
                  local: point
                })
              }
              return notReady(covered!)
            }
            default:
              return yield* this.unmatched(operation, response, id)
          }
        })
      // Where the last input sent lost the frame it went to, which left the rest of its pointer input unsent
      let frameEnded: Adapter.FrameEnded | undefined
      // Input reaches the page from here: a dialog it opens may block it, and a dialog nothing will decide fails it
      const send =
        (ready: Ready) =>
        (
          events: ReadonlyArray<Adapter.InputEvent>,
          lands: ReadonlyArray<Target.NavigableId> = [],
          more = false,
          // Whether input the browser dispatched went in, for input something in the page may have stopped
          taken: Effect.Effect<boolean, Locator.LocatorError | Target.TargetGone | Deadline.Timeout> = Effect.succeed(
            true
          )
        ) => {
          // The frame the element is in, and the others the gesture's points land in, the page's own main frame
          // among them when one does
          const frame = ready.routed.hops.at(-1)
          const frames = Array.from(new Set([...(frame === undefined ? [] : [frame.frame]), ...lands]))
          const pointer = events.some((event) => event._tag !== "Key" && event._tag !== "InsertText")
          return Effect.flatMap(
            Input.recover(
              owner.page.inputState,
              (release) => owner.runtime.model.adapter.dispatchInput(owner.page.id, release)
            ),
            (unknown) => {
              if (Option.isSome(unknown)) {
                return Effect.fail(this.error(
                  operation,
                  new Reason.BackendFailure({
                    kind: "Rejected",
                    method: "input",
                    hint: `A held input's release failed (${unknown.value}), and failed again when sent before this ` +
                      "gesture, so the page's input state is unknown"
                  }),
                  id
                ))
              }
              record.markSent()
              return input.track(
                Effect.suspend(() => {
                  const inserted = Runtime.insertsInPage(owner.runtime, events)
                  if (Option.isSome(inserted)) {
                    return Runtime.insertText(
                      owner.runtime,
                      owner.page,
                      inserted.value.text,
                      inserted.value.beforeInput,
                      id,
                      action._tag === "Fill"
                    ).pipe(
                      Effect.mapError((failure) =>
                        failure._tag === "Deadline" ? timedOut(failure) : this.sendFailure(operation, failure, record)
                      ),
                      // A fill that left the focus where the text can't go would otherwise succeed with the element
                      // unchanged. A declined insertion is one a guard stopped, so a page that ends before its guard answers
                      // ended before the fill was delivered
                      Effect.flatMap((outcome) =>
                        outcome !== "nothing" ? Effect.succeed(outcome === "inserted") : Effect.fail(this.error(
                          operation,
                          new Reason.BackendFailure({
                            kind: "Rejected",
                            method: "insertText",
                            hint:
                              "The page's editing command inserted nothing: the focus wasn't in an editable element, or the " +
                              "element stopped taking text, when the text was inserted"
                          }),
                          id,
                          record.dispatch
                        ))
                      )
                    )
                  }
                  return owner.runtime.model.adapter.dispatchInput(
                    owner.page.id,
                    events,
                    frame === undefined
                      ? undefined
                      : {
                        frame: frame.frame,
                        matrix: ready.path.at(-1)?.matrix ?? Matrix.translation(0, 0),
                        path: ready.path
                      },
                    pointer ? frames : undefined,
                    action._tag === "Point" && action.guard
                  ).pipe(
                    Effect.tap((outcome) =>
                      Effect.sync(() => {
                        frameEnded = outcome ?? undefined
                      })
                    ),
                    Effect.tapError((error) =>
                      Effect.sync(() => {
                        // A page that is gone took its input with it, and input refused before any of it was written
                        // left nothing pressed; otherwise the gesture may have left input pressed
                        if (Deadline.isTimeout(error) || (error.reason._tag !== "Gone" && error.unsent !== true)) {
                          Input.uncertain(owner.page.inputState, `${operation}: ${error.message}`, events)
                        }
                      }).pipe(Effect.andThen(Devices.restoring(owner, events)))
                    ),
                    // Cut short, by a deadline or a dialog, it may still have pressed something
                    Effect.onInterrupt(() =>
                      Effect.sync(() => Input.uncertain(owner.page.inputState, `${operation}: interrupted`, events))
                        .pipe(
                          Effect.andThen(Devices.restoring(owner, events))
                        )
                    ),
                    Effect.mapError((error) => Runtime.fromAdapter(error, id, owner.runtime.backend)),
                    Effect.raceFirst(Runtime.promptBlocked(owner.page, true)),
                    Effect.mapError((failure) =>
                      // The input may have reached the page: the error says so, and nothing is sent again. A backend
                      // that can't send input refuses before it sends any (stock WebKit's inspector)
                      failure._tag === "Gone"
                        ? failure.error
                        : failure._tag === "Reason"
                        ? this.error(
                          operation,
                          failure.reason,
                          id,
                          failure.reason._tag === "Unsupported" ? { _tag: "NotSent" } : record.dispatch
                        )
                        : timedOut()
                    ),
                    Effect.andThen(taken)
                  )
                }),
                more
              )
            }
          )
        }
      // A round that reached the deadline is the action's own Timeout, with what the record saw
      const attempts = Effect.gen({ self: this }, function*() {
        let firstObservation = true
        let annotated = false
        while (true) {
          if (navigatingFrame !== undefined) {
            const frame = navigatingFrame
            navigatingFrame = undefined
            yield* Runtime.awaitNavigations(owner.page, frame, id, record.budget.at).pipe(
              Effect.mapError((failure) =>
                failure._tag === "Deadline" ? timedOut(failure) : this.sendFailure(operation, failure, record)
              )
            )
          }
          record.notePendingNavigation(undefined)
          const left = record.left()
          if (left <= 0) return yield* Effect.fail(timedOut())
          const sample = firstObservation
          firstObservation = false
          const first = yield* round(
            Runtime.roundCap(left),
            false,
            reuseStability ? "capture" : undefined,
            false,
            sample
          ).pipe(
            Effect.flatMap(settle)
          )
          if (Option.isNone(first)) continue
          // A page that shows its actions draws this one, and waits, once, before the last check and the input; a trial
          // sends no input, so it has nothing to show
          const annotate = owner.page.execution.annotate
          let annotatedAttempt = false
          if (annotate !== undefined && !annotated && options?.trial !== true && annotatedActions.has(operation)) {
            annotated = true
            annotatedAttempt = true
            yield* annotate({
              title: `${operation.slice("Locator.".length)} ${this.diagnosticDescription[Redaction.presetNow()]}`,
              point: first.value.response.point,
              box: this.boundingBox.pipe(
                Effect.map(Option.map((box) => ({ x: box.x, y: box.y, width: box.width, height: box.height }))),
                Effect.catch(() => Effect.succeedNone)
              )
            })
          }
          // Input to a page is serialized; acquiring the permit takes from the deadline, and the checks run again
          const underPermit = Effect.fnUntraced(function*(
            this: LocatorImpl,
            stability?: string,
            held?: Runtime.FrameEvidence
          ) {
            const apply = options?.trial !== true
            // Sequence numbers are strictly monotonic in page.input permit order for the per-scope stray guard watermark.
            const guardSeq = ++guardTokens
            const guardScope = `${owner.runtime.guardScope}:${owner.page.id}`
            // Where the verdict of the guard this attempt arms arrives, on a backend that sends it
            const verdict = yield* this.verdict(action, apply, guardSeq)
            const guardId = Option.isSome(verdict) ? verdict.value.request.token : `${owner.page.id}:${guardSeq}`
            let armedDoc: Target.DocumentId | undefined
            const armedOthers: Array<{ readonly frame: Target.NavigableId; readonly document: Target.DocumentId }> = []
            const inFlightStrayRemovals: Array<{
              readonly other: { readonly frame: Target.NavigableId; readonly document: Target.DocumentId }
              readonly removal: Fiber.Fiber<Option.Option<Runtime.StrayVerdict>>
            }> = []
            // The frame of the target's document while `armedDoc` holds it
            let armedDocFrame: Target.NavigableId = owner.page.id
            const disarmDetached = (document: Target.DocumentId, frame: Target.NavigableId, inTurn: InTurn) =>
              inTurn(
                frame,
                Runtime.releaseInDocument(owner.runtime, document, { op: "disarm", guard: guardId }, id)
              ).pipe(
                Operation.detached,
                Effect.ignore,
                Effect.forkIn(owner.runtime.model.scope, { startImmediately: true })
              )
            // The document whose field is watched for a fill's text or deletion, until the watch is read, and whether a
            // round that may arm one is still to answer, which leaves any of the page's documents holding it
            let watchedDoc: Target.DocumentId | undefined
            let watchArming = false
            const unwatchDetached = Effect.suspend(() => {
              const state = owner.page.state.getUnsafe()
              const documents = watchedDoc !== undefined
                ? [watchedDoc]
                : !watchArming
                ? []
                : [
                  ...(state.status._tag === "Open" ? [state.status.document.id] : []),
                  ...state.frames.flatMap((frame) => Option.toArray(frame.document))
                ]
              watchedDoc = undefined
              watchArming = false
              return Effect.forEach(
                new Set(documents),
                (document) =>
                  Runtime.releaseInDocument(
                    owner.runtime,
                    document,
                    { op: "insertionRead", watch: guardId },
                    id
                  ).pipe(
                    Operation.detached,
                    Effect.ignore,
                    Effect.forkIn(owner.runtime.model.scope, { startImmediately: true })
                  ),
                { discard: true }
              )
            })
            const disarmStrayDetached = (
              other: { readonly frame: Target.NavigableId; readonly document: Target.DocumentId },
              inTurn: InTurn
            ) =>
              inTurn(
                other.frame,
                Runtime.disarmStrayPointerGuard(owner.runtime, other.document, guardScope, guardSeq, id)
              ).pipe(
                Operation.detached,
                Effect.catch(() => Effect.succeedNone),
                Effect.forkIn(owner.runtime.model.scope, { startImmediately: true }),
                Effect.tap((removal) =>
                  Effect.sync(() => {
                    inFlightStrayRemovals.push({ other, removal })
                  })
                )
              )
            const sourceFrameOf = (routed: Runtime.Routed): Target.NavigableId =>
              routed.hops.at(-1)?.frame ?? owner.page.id
            const disarmBeforeRetry = (sourceFrame: Target.NavigableId): Effect.Effect<void> =>
              Effect.gen({ self: this }, function*() {
                const { docRemoval, otherRemovals } = yield* Effect.uninterruptible(
                  Effect.gen(function*() {
                    const doc = armedDoc
                    armedDoc = undefined
                    const others = armedOthers.splice(0)
                    const inTurn = yield* takingTurns(owner.runtime, owner.page)
                    const docRemoval = doc === undefined
                      ? undefined
                      : yield* disarmDetached(doc, armedDocFrame, inTurn)
                    const otherRemovals = yield* Effect.forEach(
                      others,
                      (other) => Effect.map(disarmStrayDetached(other, inTurn), (removal) => ({ other, removal }))
                    )
                    return { docRemoval, otherRemovals }
                  })
                )
                const waits: Array<Effect.Effect<void>> = []
                if (
                  docRemoval !== undefined &&
                  Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, sourceFrame) === undefined
                ) {
                  waits.push(
                    Effect.raceFirst(
                      Fiber.join(docRemoval).pipe(Effect.asVoid),
                      Runtime.navigationPending(owner.page, sourceFrame).pipe(Effect.asVoid)
                    )
                  )
                }
                for (const { other, removal } of otherRemovals) {
                  if (
                    Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, other.frame) === undefined
                  ) {
                    waits.push(
                      Effect.raceFirst(
                        Fiber.join(removal).pipe(Effect.asVoid),
                        Runtime.navigationPending(owner.page, other.frame).pipe(Effect.asVoid)
                      )
                    )
                  }
                }
                if (waits.length === 0) return
                yield* Effect.raceFirst(
                  Effect.all(waits, { concurrency: "unbounded", discard: true }),
                  Runtime.promptBlocked(owner.page).pipe(Effect.ignore)
                ).pipe(BrowserClock.until(record.budget.at), Effect.asVoid)
              })
            const armOthers = (
              targetDoc: Target.DocumentId,
              sourceFrame: Target.NavigableId,
              destinationFrame?: Target.NavigableId,
              /** The point in `targetDoc` the gesture starts at, when the target shows a document there. */
              shownPoint?: { readonly x: number; readonly y: number }
            ): Effect.Effect<
              "armed" | { readonly navigating: Target.NavigableId },
              Locator.LocatorError | Target.TargetGone | Deadline.Timeout
            > =>
              Effect.gen({ self: this }, function*() {
                const requiredFrames = destinationFrame !== undefined && destinationFrame !== sourceFrame
                  ? [sourceFrame, destinationFrame] as const
                  : [sourceFrame] as const
                const requiredSet = new Set<Target.NavigableId>(requiredFrames)
                const pendingRequired = (state: Model.PageState): Target.NavigableId | undefined =>
                  requiredFrames.find((frame) => Runtime.pendingNavigation(state, owner.page.id, frame) !== undefined)
                const state = owner.page.state.getUnsafe()
                const alreadyNavigating = pendingRequired(state)
                if (alreadyNavigating !== undefined) {
                  yield* disarmBeforeRetry(sourceFrame)
                  return { navigating: alreadyNavigating } as const
                }
                const others: Array<{ readonly frame: Target.NavigableId; readonly document: Target.DocumentId }> = []
                const seen = new Set<Target.DocumentId>([targetDoc])
                if (
                  state.status._tag === "Open" &&
                  !seen.has(state.status.document.id) &&
                  Runtime.pendingNavigation(state, owner.page.id, owner.page.id) === undefined
                ) {
                  seen.add(state.status.document.id)
                  others.push({ frame: owner.page.id, document: state.status.document.id })
                }
                for (const frame of state.frames) {
                  if (
                    Option.isSome(frame.document) &&
                    !seen.has(frame.document.value) &&
                    Runtime.pendingNavigation(state, owner.page.id, frame.id) === undefined
                  ) {
                    seen.add(frame.document.value)
                    others.push({ frame: frame.id, document: frame.document.value })
                  }
                }
                if (others.length === 0) return "armed" as const
                // The frames the target shows where the gesture starts, and those nested in them, are meant to take it
                const meant = shownPoint === undefined
                  ? Effect.succeed(new Set<Target.NavigableId>())
                  : Runtime.framesShownAt(owner.runtime, owner.page, targetDoc, sourceFrame, shownPoint, id).pipe(
                    Effect.map((shown) => {
                      const within = new Set(shown)
                      const { frames } = owner.page.state.getUnsafe()
                      for (let added = true; added;) {
                        added = false
                        for (const frame of frames) {
                          if (!within.has(frame.id) && within.has(frame.parent)) {
                            within.add(frame.id)
                            added = true
                          }
                        }
                      }
                      return within
                    })
                  )
                // The turns' time starts with the first arm, after the lookup of the frames the target shows
                const armEach = Effect.fnUntraced(function*(within: ReadonlySet<Target.NavigableId>) {
                  const inTurn = yield* takingTurns(owner.runtime, owner.page)
                  yield* Effect.forEach(
                    others,
                    (other) =>
                      inTurn(
                        other.frame,
                        Effect.suspend(() => {
                          const required = requiredSet.has(other.frame)
                          if (
                            !required &&
                            Runtime.pendingNavigation(owner.page.state.getUnsafe(), owner.page.id, other.frame) !==
                              undefined
                          ) {
                            return Effect.void
                          }
                          armedOthers.push(other)
                          const arm = Runtime.armStrayPointerGuard(
                            owner.runtime,
                            other.document,
                            guardScope,
                            guardSeq,
                            id,
                            // A frame the gesture is meant for gets a witness in place of a guard
                            within.has(other.frame)
                          )
                          return required
                            ? arm
                            : Effect.raceFirst(
                              arm,
                              Runtime.navigationPending(owner.page, other.frame).pipe(Effect.asVoid)
                            )
                        })
                      ),
                    { concurrency: "unbounded", discard: true }
                  )
                })
                const batch = meant.pipe(Effect.flatMap(armEach), Effect.as("armed" as const))
                const requiredNavigating = requiredFrames.length === 1
                  ? Effect.as(Runtime.navigationPending(owner.page, sourceFrame), { navigating: sourceFrame } as const)
                  : Effect.raceFirst(
                    Effect.as(Runtime.navigationPending(owner.page, sourceFrame), { navigating: sourceFrame } as const),
                    Effect.as(
                      Runtime.navigationPending(owner.page, destinationFrame!),
                      { navigating: destinationFrame! } as const
                    )
                  )
                const outcome = yield* Effect.raceFirst(
                  batch,
                  Effect.raceFirst(requiredNavigating, Runtime.promptBlocked(owner.page))
                ).pipe(
                  Effect.mapError((failure) =>
                    failure._tag === "Deadline" ? timedOut(failure) : this.sendFailure(operation, failure, record)
                  )
                )
                if (outcome !== "armed") {
                  yield* disarmBeforeRetry(sourceFrame)
                  return outcome
                }
                const nowNavigating = pendingRequired(owner.page.state.getUnsafe())
                if (nowNavigating !== undefined) {
                  yield* disarmBeforeRetry(sourceFrame)
                  return { navigating: nowNavigating } as const
                }
                return "armed" as const
              })
            const reportToken = `${guardScope} ${guardSeq}`
            const reported = apply && action._tag === "Point" && action.guard &&
                owner.runtime.model.adapter.guardReports !== undefined
              ? yield* owner.runtime.model.guardReports(reportToken)
              : undefined
            // The frame of a guard the round armed, from the round until `perform`, whose own error handling takes
            // it over: a failure in between awaits its removal, as `perform`'s does
            let armedFrame: Target.NavigableId | undefined
            return yield* Effect.gen({ self: this }, function*() {
              watchArming = apply && this.watches(action)
              const answer = yield* round(
                Runtime.roundCap(record.left()),
                apply,
                stability,
                true,
                false,
                Option.isSome(verdict) ? verdict.value.request : undefined,
                guardId,
                reported === undefined ? undefined : reportToken,
                held
              ).pipe(
                Effect.tap((result) =>
                  Effect.sync(() => {
                    if (
                      !("_tag" in result) && apply && action._tag === "Point" && action.guard &&
                      result.response._tag === "Ready"
                    ) {
                      armedDoc = result.routed.document
                      armedDocFrame = sourceFrameOf(result.routed)
                    }
                  })
                )
              )
              if ("_tag" in answer) {
                record.markNotSent()
                if (answer._tag === "Navigating") navigatingFrame = answer.frame
                return "again" as const
              }
              armedFrame = sourceFrameOf(answer.routed)
              if (watchArming && answer.response._tag === "Ready" && answer.response.watched === true) {
                watchedDoc = answer.routed.document
              }
              watchArming = false
              const again = yield* settle(answer).pipe(
                // A guard the round armed comes off when the point outside its frame wasn't ready
                Effect.tap((ready) =>
                  Option.isNone(ready) && armedDoc !== undefined
                    ? disarmBeforeRetry(sourceFrameOf(answer.routed))
                    : Effect.void
                )
              )
              if (Option.isNone(again)) return "again" as const
              if (extra.checkAlso !== undefined) {
                const sourceFrame = sourceFrameOf(again.value.routed)
                const also = yield* extra.checkAlso({ attempt, sourceFrame })
                if (also !== "ready") {
                  yield* disarmBeforeRetry(sourceFrame)
                  record.markNotSent()
                  if ("navigating" in also) navigatingFrame = also.navigating
                  else for (const reason of also.retry) record.observe(reason)
                  return "again" as const
                }
              }
              // A trial stops at the last check, holding the permit as the action would
              if (options?.trial === true) return { done: again.value.response }
              // Input sent to the focused element starts at the page's top document: each document on the way to the
              // element's must have the focus on the iframe that leads there, or, for keys, on nothing in particular
              const response = again.value.response
              if (
                again.value.routed.hops.length > 0 &&
                ((action._tag === "Focus" && action.recipient === true) ||
                  (action._tag === "Fill" && response._tag === "Ready" && response.fill !== "set"))
              ) {
                const focused = yield* this.framesFocused(
                  operation,
                  again.value.routed,
                  action._tag === "Focus",
                  record,
                  id
                )
                if (focused !== "focused") {
                  yield* unwatchDetached
                  if (focused !== "moved") navigatingFrame = focused.frame
                  return "again" as const
                }
              }
              unconfirmed = sentInput
              const sourceFrame = sourceFrameOf(again.value.routed)
              armedFrame = undefined
              const done = yield* perform(again.value.response, {
                send: send(again.value),
                sourceFrame,
                local: again.value.local,
                armOthers: (destinationFrame) =>
                  armOthers(
                    again.value.routed.document,
                    sourceFrame,
                    destinationFrame,
                    again.value.response.shows === true ? again.value.local ?? undefined : undefined
                  ),
                disarm: disarmBeforeRetry(sourceFrame),
                sendFill: (events) =>
                  watchedDoc === undefined
                    ? send(again.value)(events)
                    : this.sendWatched(
                      operation,
                      watchedDoc,
                      guardId,
                      record,
                      events,
                      send(again.value),
                      Option.isSome(verdict) ? verdict.value.decided : undefined,
                      () => {
                        watchedDoc = undefined
                      }
                    ),
                disarmSent: (presses) =>
                  this.disarmSent(
                    again.value.routed.document,
                    sourceFrame,
                    guardId,
                    id,
                    presses,
                    Option.isSome(verdict) ? verdict.value.decided : undefined,
                    () => {
                      const doc = armedDoc
                      const others = armedOthers.splice(0)
                      // In the direct single-document non-verdict path, keep armedDoc set until disarm completes so an
                      // interrupt mid-disarm still cleans up via underPermit's ensuring finalizer.
                      if (Option.isSome(verdict) || others.length > 0) armedDoc = undefined
                      return { doc, others }
                    },
                    disarmStrayDetached,
                    () => {
                      armedDoc = undefined
                    },
                    reported,
                    frameEnded
                  ).pipe(
                    Effect.flatMap((answer) =>
                      Option.isSome(answer) && answer.value === pressUnknown
                        ? Effect.fail(this.error(
                          operation,
                          new Reason.BackendFailure({
                            kind: "Rejected",
                            method: "input",
                            hint:
                              "The page or iframe started navigating, or the iframe was removed, during the input, so " +
                              "whether the press landed is unknown"
                          }),
                          id,
                          { _tag: "MayHaveBeenSent" }
                        ))
                        : Effect.succeed(answer as Option.Option<string>)
                    )
                  ),
                attempt,
                unconfirmed: (said) => {
                  unconfirmed = said
                  // With nothing sent yet, the timeout is the action's, saying what it saw
                  return () =>
                    record.dispatch._tag === "NotSent"
                      ? timedOut()
                      : record.timeout(
                        record.dispatch._tag === "MayHaveBeenSent" ? Option.some(said) : Option.none()
                      )
                },
                guardFill: (events) =>
                  this.guardFill(
                    operation,
                    again.value.routed,
                    record,
                    events,
                    () => input.delivered() === true,
                    send(again.value)
                  )
              }, record)
              if (done === "done") return { done: again.value.response }
              if ("navigating" in done) {
                record.markNotSent()
                input.stopped()
                navigatingFrame = done.navigating
                return "again" as const
              }
              // The guard stopped the gesture before the page saw it: nothing happened, so check again
              record.markNotSent()
              input.stopped()
              record.observe(done.retry)
              return "again" as const
            }).pipe(
              Effect.onError((cause) =>
                armedFrame !== undefined && armedDoc !== undefined && !Cause.hasInterruptsOnly(cause)
                  ? disarmBeforeRetry(armedFrame)
                  : Effect.void
              ),
              Effect.ensuring(Effect.gen({ self: this }, function*() {
                const doc = armedDoc
                armedDoc = undefined
                const others = armedOthers.splice(0)
                yield* unwatchDetached
                const inTurn = yield* takingTurns(owner.runtime, owner.page)
                if (doc !== undefined) yield* disarmDetached(doc, armedDocFrame, inTurn)
                for (const other of others) yield* disarmStrayDetached(other, inTurn)
                const pending = inFlightStrayRemovals.splice(0)
                for (const { other, removal } of pending) {
                  yield* this.trackInputGuardCleanup(operation, other, removal, false)
                }
                if (Option.isSome(verdict)) yield* verdict.value.forget
                if (reported !== undefined) yield* owner.runtime.model.forgetGuard(reportToken)
              }))
            )
          }).bind(this)
          const permitted = Effect.gen(function*() {
            if (reuseStability && !annotatedAttempt) {
              const immediate = yield* owner.page.input.withPermitsIfAvailable(1)(
                underPermit(first.value.response.stability, { seen: first.value.seen })
              )
              if (Option.isSome(immediate)) return immediate.value
            }
            // Queued input, or an attempt that paused to annotate, always takes new stability samples, even if the
            // page hasn't rendered while waiting.
            return yield* owner.page.input.withPermit(underPermit())
          })
          const outcome = yield* record.bound(permitted, () => hint()).pipe(
            Effect.mapError((error) =>
              Deadline.isTimeout(error) && record.dispatch._tag !== "MayHaveBeenSent" &&
                record.pendingNavigation !== undefined
                ? Operation.markPendingNavigationTimeout(error)
                : error
            )
          )
          if (outcome !== "again") return extra.result === undefined ? undefined as A : extra.result(outcome.done)
          attempt = {}
          samples = undefined
        }
      })
      const outcome = attempts.pipe(
        Effect.catchTag("Deadline", (failure) => Effect.fail(timedOut(failure))),
        // A call in flight answers for the page's end: the action itself may close its page
        Effect.raceFirst(Runtime.pageEndedAfter(owner.page, input))
      )
      // An action with no result completes once the browser has taken all of the input that closed its own page. One
      // that applied itself in a single call into the page, sending no input, has that call's answer in its record
      const delivered = () =>
        input.delivered() ?? (record.dispatch._tag === "Acknowledged" && record.dispatch.result === "ok")
      return yield* (extra.result === undefined
        ? Runtime.completesOnOwnClose(owner.page, delivered)(
          outcome as Effect.Effect<void, Effect.Error<typeof outcome>>
        ) as typeof outcome
        : outcome)
    }).pipe(
      Operation.named(operation, {
        attributes: {
          "browser.locator": this.diagnosticDescription,
          "browser.page.id": owner.page.id,
          ...(options?.checks === undefined ? {} : { "browser.action.checks": JSON.stringify(options.checks) }),
          ...(extra.redacted === true ? { "browser.action.redacted": true } : {}),
          ...extra.attributes
        }
      }),
      // What a recording's DOM snapshots mark as the action's target
      Effect.provideService(
        Recorders.CurrentSubject,
        Option.some({ steps: this.steps, secret: extra.redacted === true })
      )
    )
  }

  // ── Values ──

  [Equal.symbol](that: unknown): boolean {
    return that instanceof LocatorImpl && that.owner.page.id === this.owner.page.id &&
      JSON.stringify(that.steps) === JSON.stringify(this.steps) && Equal.equals(that.label, this.label)
  }
  [Hash.symbol](): number {
    return Hash.string(`${this.owner.page.id} ${JSON.stringify(this.steps)}`)
  }
  pipe() {
    return pipeArguments(this, arguments)
  }
  override toString() {
    return `Locator(${this.displayName})`
  }
  toJSON() {
    return { _id: "Locator", page: this.owner.page.id, locator: this.displayName }
  }
}

/** A locator's refusal of an input to one of its operations, naming the locator as its own refusals do. */
export const refusal = (locator: Locator.Locator, operation: string, reason: Locator.LocatorErrorReason) =>
  (locator as LocatorImpl).error(operation, reason, Operation.idNow())

/** The attribute `getByTestId` matches on the owner's page: its context's setting, read when a locator is made. */
const testIdAttribute = (owner: Owner): string => owner.page.contextEntry.state.getUnsafe().settings.testIdAttribute

/** A page's root locator queries. */
export const pageQueries = (owner: Owner): Locator.Queries<Locator.Locator> =>
  queries([], (steps) => new LocatorImpl(owner, steps), () => testIdAttribute(owner))

/**
 * The steps of `other` from the document `steps` end in: without the frames it shares with them, and as they are
 * when it was built from the page. One in another frame, or a snapshot's ref, which names one element wherever it
 * is, is a mistake in the code, a defect.
 */
const relativeTo = (steps: ReadonlyArray<Engine.Step>, other: LocatorImpl, member: string) => {
  const prefix = steps.slice(0, steps.findLastIndex((step) => step._tag === "Frame" || step._tag === "AnyFrame") + 1)
  const rest = startsWith(other.steps, prefix) ? other.steps.slice(prefix.length) : other.steps
  if (rest.some((step) => step._tag === "Frame" || step._tag === "AnyFrame")) {
    throw new Error(`${member}: the other locator is in another frame`)
  }
  if (rest.some((step) => step._tag === "Ref")) {
    throw new Error(`${member}: the other locator is a snapshot's ref, which can't be found inside another locator`)
  }
  return rest
}

/** Whether `steps` begins with `prefix`. */
const startsWith = (steps: ReadonlyArray<Engine.Step>, prefix: ReadonlyArray<Engine.Step>) =>
  prefix.length <= steps.length && JSON.stringify(steps.slice(0, prefix.length)) === JSON.stringify(prefix)

/**
 * An iframe's document, entered by its element: the iframe's steps and a boundary, which
 * every locator it makes begins with.
 */
export const frameLocator = (owner: Owner, steps: ReadonlyArray<Engine.Step>): Locator.FrameLocator => {
  const inside: ReadonlyArray<Engine.Step> = [...steps, { _tag: "Frame" }]
  const make = (each: ReadonlyArray<Engine.Step>) => new LocatorImpl(owner, each)
  // The frame's document, by its root element
  const root = () => queries(inside, make, () => testIdAttribute(owner)).locator(":root") as LocatorImpl
  return {
    ...queries(inside, make, () => testIdAttribute(owner)),
    locator: (selector: string | Locator.XPath | Locator.ReadonlyLocator) => {
      if (!Locator.isLocator(selector)) {
        return make([...inside, selectorStep(selector)])
      }
      if (!(selector instanceof LocatorImpl) || selector.owner.page.id !== owner.page.id) {
        throw new Error("FrameLocator.locator: the other locator belongs to another page")
      }
      return make([...inside, ...relativeTo(inside, selector, "FrameLocator.locator")])
    },
    owner: make(steps),
    frame: (iframe) => {
      if (!(iframe instanceof LocatorImpl) || iframe.owner.page.id !== owner.page.id) {
        throw new Error("FrameLocator.frame: the iframe's locator belongs to another page")
      }
      if (
        !startsWith(iframe.steps, inside) ||
        Runtime.split(iframe.steps).frames.length !== Runtime.split(inside).frames.length
      ) {
        throw new Error(
          "FrameLocator.frame: the iframe's locator isn't in this frame; build it from this frame locator"
        )
      }
      return frameLocator(owner, iframe.steps)
    },
    addScriptTag: (script, options) =>
      root().addTagIn<HTMLScriptElement>(
        "FrameLocator.addScriptTag",
        Tags.script(owner.runtime, script, options)
      ),
    addStyleTag: (style) =>
      root().addTagIn<HTMLStyleElement | HTMLLinkElement>(
        "FrameLocator.addStyleTag",
        Tags.style(owner.runtime, style)
      ),
    get anyFrame() {
      return anyFrameLocator(owner, inside)
    },
    get resolve() {
      return make(steps).resolveFrame(inside)
    },
    toString: () => `FrameLocator(page.frame(page.${describeSteps(steps)}))`
  } as Locator.FrameLocator
}

/**
 * A search of the document `within` leads to and the frames under it: a search step after `within`, which every
 * locator it makes begins with.
 */
export const anyFrameLocator = (owner: Owner, within: ReadonlyArray<Engine.Step>): Locator.AnyFrameLocator => {
  const inside: ReadonlyArray<Engine.Step> = [...within, { _tag: "AnyFrame" }]
  const make = (each: ReadonlyArray<Engine.Step>) => new LocatorImpl(owner, each)
  return {
    ...queries(inside, make, () => testIdAttribute(owner)),
    locator: (selector: string | Locator.XPath | Locator.ReadonlyLocator) => {
      if (!Locator.isLocator(selector)) return make([...inside, selectorStep(selector)])
      if (!(selector instanceof LocatorImpl) || selector.owner.page.id !== owner.page.id) {
        throw new Error("AnyFrameLocator.locator: the other locator belongs to another page")
      }
      return make([...inside, ...relativeTo(inside, selector, "AnyFrameLocator.locator")])
    },
    frame: (iframe) => {
      if (!(iframe instanceof LocatorImpl) || iframe.owner.page.id !== owner.page.id) {
        throw new Error("AnyFrameLocator.frame: the iframe's locator belongs to another page")
      }
      const theirs = Runtime.split(iframe.steps)
      if (
        !startsWith(iframe.steps, inside) || !theirs.searched ||
        theirs.frames.length !== Runtime.split(inside).frames.length
      ) {
        throw new Error(
          "AnyFrameLocator.frame: the iframe's locator isn't in this frame; build it from this search"
        )
      }
      return frameLocator(owner, iframe.steps)
    },
    toString: () => `AnyFrameLocator(page.${describeSteps(inside)})`
  } as Locator.AnyFrameLocator
}

/** `page.frame(iframe)`: the iframe may be any locator of the page's, one in a frame included. */
export const pageFrame = (owner: Owner, iframe: Locator.ReadonlyLocator): Locator.FrameLocator => {
  if (!(iframe instanceof LocatorImpl) || iframe.owner.page.id !== owner.page.id) {
    throw new Error("Page.frame: the iframe's locator belongs to another page")
  }
  return frameLocator(owner, iframe.steps)
}

/** Sent only by dispatchEvent; no constructor lookup or event state is added to engine installation. */
function dispatchDOMEvent(
  element: Element,
  data: { readonly type: string; readonly eventClass: string },
  init: Readonly<Record<string, unknown>>
) {
  const { type, eventClass } = data
  if (!element.isConnected) return "detached"
  const constructors = {
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    PointerEvent: globalThis.PointerEvent,
    FocusEvent: globalThis.FocusEvent,
    WheelEvent: globalThis.WheelEvent,
    InputEvent: globalThis.InputEvent,
    DragEvent: globalThis.DragEvent,
    TouchEvent: globalThis.TouchEvent,
    DeviceOrientationEvent: globalThis.DeviceOrientationEvent,
    DeviceMotionEvent: globalThis.DeviceMotionEvent
  }
  const Constructor = Object.prototype.hasOwnProperty.call(constructors, eventClass)
    ? constructors[eventClass as keyof typeof constructors] :
    undefined
  if (typeof Constructor !== "function") return "unsupported"
  let event: Event
  try {
    event = new Constructor(type, { bubbles: true, cancelable: true, composed: true, ...init })
  } catch {
    return "invalid"
  }
  element.dispatchEvent(event)
  return "sent"
}
