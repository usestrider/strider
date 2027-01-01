/**
 * Captures: a page's options mapped onto the contract's. A screenshot's area is the
 * viewport, the full page, a clip in the document's CSS pixels, or an element's box, which the engine measures in
 * its frame and each iframe's place carries into the page's document. A PDF's paper and margins are inches.
 * What a backend can't do fails with `Unsupported`, from the adapter.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import type * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import * as Locator from "../Locator.ts"
import * as Page from "../Page.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import type * as Engine from "./engine.ts"
import * as LocatorImpl from "./locator.ts"
import * as Matrix from "./matrix.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import * as Runtime from "./runtime.ts"

const pageError = (operation: string, reason: Page.PageErrorReason, id: Diagnostics.OperationId) =>
  Redaction.withReasonMessage(new Page.PageError({ operation, reason, diagnostics: Operation.diagnostics(id) }))

const invalid = (
  operation: string,
  id: Diagnostics.OperationId,
  input: string,
  expected: string,
  hint: string | ((preset: Diagnostics.Preset) => string)
) =>
  pageError(
    operation,
    typeof hint === "string"
      ? new Reason.InvalidInput({ input, expected, hint })
      : Redaction.presetReason((preset) => new Reason.InvalidInput({ input, expected, hint: hint(preset) })),
    id
  )

/** A failure to reach the engine or the adapter, as the page's errors say it. */
const failed = (operation: string, record: Operation.Record) => (failure: Runtime.SendFailure) => {
  if (failure._tag === "Gone") return failure.error
  if (failure._tag === "Reason") return pageError(operation, failure.reason, record.id)
  if (failure.error !== undefined) return failure.error
  const timeout = record.timeout(Option.some(failure.hint ?? "The page didn't answer before the deadline"))
  return failure.pendingNavigation === true ? Operation.markPendingNavigationTimeout(timeout) : timeout
}

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** The checks an element capture waits for, of an action's: none but `visible` and `stable`. */
export const captureChecks = (checks: Page.ScreenshotChecks | undefined): Engine.Checks | undefined => {
  const visible = checks?.visible ?? true
  const stable = checks?.stable === false
    ? 0
    : typeof checks?.stable === "object"
    ? checks.stable.frames
    : 2
  if (!visible && stable === 0) return undefined
  return {
    rendered: false,
    visible,
    enabled: false,
    editable: false,
    notInert: false,
    inViewport: false,
    stable,
    receivesPointer: false
  }
}

/**
 * An element's box in the page's document, in CSS pixels: its box in its frame's viewport, mapped through each
 * iframe's place, and the page's scroll offset. The box of a turned one is the upright box that holds it. With checks, the engine checks the element at each animation frame until
 * they pass, within the capture's deadline, and the box is the one the passing check read; nothing is scrolled.
 * Without, the element is measured once, now; an iframe that moves while its place is read is read again, and one
 * the backend can't map fails the capture.
 */
const elementBox = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  locator: LocatorImpl.LocatorImpl,
  checks: Engine.Checks | undefined,
  operation: string,
  record: Operation.Record
): Effect.Effect<Option.Option<Box> | Page.PageError, Runtime.SendFailure> =>
  Effect.gen(function*() {
    const id = record.id
    const at = record.budget.at
    const strict = (response: Extract<Engine.Response, { _tag: "Strict" }>) =>
      pageError(
        operation,
        Redaction.presetReason((preset) =>
          new Locator.StrictViolation({
            count: response.count,
            candidates: response.candidates,
            suggestions: [],
            hint: `${response.count} elements match ${
              locator.diagnosticDescription[preset]
            }, and a capture needs exactly one`
          })
        ),
        id
      )
    const unmatched = (response: Engine.Response) => {
      const why = response._tag === "StaleRef"
        ? `its ref is stale (${response.why})`
        : `the engine answered ${response._tag}`
      return invalid(operation, id, "area", "a locator that matches one element", (preset) =>
        `${locator.diagnosticDescription[preset]}: ${why}`)
    }
    while (true) {
      let measured: {
        readonly answer: Runtime.Answer
        readonly rect: Box
        readonly scroll: { readonly x: number; readonly y: number }
      }
      if (checks === undefined) {
        const answer = yield* Runtime.sendRouted(runtime, page, { op: "rect", steps: locator.steps }, id, at)
        const response = answer.response
        // With its checks off, a capture doesn't wait: the element is there now, or the capture says why it isn't
        if (response._tag === "NoMatch") {
          return pageError(
            operation,
            Redaction.presetReason((preset) =>
              new Locator.NoMatch({
                hint: `${
                  locator.diagnosticDescription[preset]
                }: with its checks off, a capture doesn't wait for the element`
              })
            ),
            id
          )
        }
        if (response._tag === "Strict") {
          return strict(response)
        }
        if (response._tag !== "Rect") {
          return unmatched(response)
        }
        measured = { answer, rect: response.rect, scroll: response.scroll }
      } else {
        // What the checks last saw, as the capture's timeout says it
        const hint = () =>
          Option.map(
            Option.fromNullishOr(record.history.at(-1)?.value as Engine.NotReady | undefined),
            (reason) =>
              LocatorImpl.explain(reason, checks.stable, false)
          )
        // What each round sampled, for the next to go on from: the page keeps none of it, so a capture that ends,
        // however it ends, leaves nothing there
        let samples: Engine.StabilitySamples | undefined
        let frameSamples: Runtime.FrameEvidence["samples"]
        const rounds = Effect.gen(function*() {
          while (true) {
            const left = record.left()
            if (left <= 0) {
              return yield* Effect.fail<Runtime.SendFailure>({ _tag: "Deadline", hint: Option.getOrUndefined(hint()) })
            }
            const answer = yield* Runtime.sendRouted(
              runtime,
              page,
              {
                op: "act",
                steps: locator.steps,
                checks,
                cap: Runtime.roundCap(left),
                action: { _tag: "Measure" },
                apply: false,
                ...(samples === undefined ? {} : { samples })
              },
              id,
              at,
              undefined,
              { samples: frameSamples }
            ).pipe(
              Effect.mapError((failure): Runtime.SendFailure =>
                failure._tag === "Deadline" && failure.hint === undefined && failure.error === undefined
                  ? { _tag: "Deadline", hint: Option.getOrUndefined(hint()) }
                  : failure
              )
            )
            const response = answer.response
            if (response._tag === "Strict") {
              return strict(response)
            }
            if (response._tag === "NotReady") {
              for (const reason of response.history) {
                record.observe(reason)
              }
              frameSamples = answer.frameSamples ?? frameSamples
              // An iframe's answer says nothing of the element's samples, which still stand
              if (answer.frameMoved !== true) {
                samples = response.samples
              }
              continue
            }
            if (response._tag !== "Ready" || response.box === undefined) {
              return unmatched(response)
            }
            return { answer, rect: response.box.rect, scroll: response.box.scroll }
          }
        })
        const result = yield* rounds
        if (Page.isPageError(result)) {
          return result
        }
        measured = result
      }
      const { answer, rect } = measured
      const targetFrame = answer.routed.hops.at(-1)?.frame ?? page.id
      let corners = [
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.width, y: rect.y },
        { x: rect.x + rect.width, y: rect.y + rect.height },
        { x: rect.x, y: rect.y + rect.height }
      ]
      let unmappable: Engine.NotReady | undefined
      let scroll = measured.scroll
      let navigating = false
      for (const [index, hop] of [...answer.routed.hops.entries()].reverse()) {
        if (Runtime.pendingNavigation(page.state.getUnsafe(), page.id, targetFrame) !== undefined) {
          navigating = true
          break
        }
        const frame = yield* Effect.raceFirst(
          Effect.map(
            Runtime.readFrame(
              runtime,
              answer.routed,
              index,
              {
                op: "frame",
                steps: hop.steps,
                scroll: false,
                point: null,
                identity: hop.identity,
                ...(answer.seen === undefined ? {} : { seen: answer.seen[index]! }),
                ...Runtime.shownAt(answer.routed.hops, index)
              },
              id,
              (request) =>
                Runtime.sendToDocument(runtime, page, hop.document, request, id)
            ),
            (value) => ({ _tag: "Answer" as const, value })
          ),
          Effect.as(Runtime.navigationPending(page, targetFrame), { _tag: "Navigating" as const })
        )
        if (frame._tag === "Navigating") {
          navigating = true
          break
        }
        const { response } = frame.value
        if (Option.isNone(response) || response.value._tag !== "Frame") {
          return Option.none()
        }
        const { matrix, moved } = response.value
        if (matrix === null) {
          unmappable = frame.value.unmappable ?? { _tag: "NotStable" }
          break
        }
        if (moved !== undefined) {
          unmappable = { _tag: "NotStable", frame: moved }
          break
        }
        corners = corners.map((corner) =>
          Matrix.project(matrix, corner)
        )
        scroll = response.value.scroll
      }
      if (navigating) {
        yield* Runtime.awaitNavigations(page, targetFrame, id, at)
        continue
      }
      if (unmappable !== undefined) {
        // A frame that moved as it was read is read again, until the deadline. One the browser can't map is waited for
        // by a capture that waits for its element, and said at once by one with its checks off
        if (checks === undefined && unmappable._tag === "UnmappableFrame") {
          const why = LocatorImpl.explain(unmappable, 0, false)
          return invalid(operation, id, "area", "an element in a frame the browser can map", () => why)
        }
        record.observe(unmappable)
        continue
      }
      const xs = corners.map((corner) => corner.x)
      const ys = corners.map((corner) => corner.y)
      const left = Math.min(...xs)
      const top = Math.min(...ys)
      return Option.some({
        x: left + scroll.x,
        y: top + scroll.y,
        width: Math.max(...xs) - left,
        height: Math.max(...ys) - top
      })
    }
  })

/**
 * The smallest rectangle of whole CSS pixels that holds a box, so an element with fractional edges is captured with
 * its last row and column. Each edge is pulled in by a thousandth of a pixel first, so a box a rounding error past a
 * whole pixel, as at 10.0000001, isn't widened by one. A side shorter than that would be pulled in to nothing, so a
 * positive side keeps at least the one whole pixel its start is in.
 */
const enclosing = (box: Box): Box => {
  const side = (start: number, length: number) => {
    const from = Math.floor(start + 1e-3)
    const to = Math.ceil(start + length - 1e-3)
    return to > from ? { from, length: to - from } : { from: Math.floor(start), length: 1 }
  }
  const horizontal = side(box.x, box.width)
  const vertical = side(box.y, box.height)
  return { x: horizontal.from, y: vertical.from, width: horizontal.length, height: vertical.length }
}

/** The page's current documents, its frames' included, each with the frame it is the document of. */
const documentsOf = (
  state: Model.PageState,
  page: Model.PageEntry
): ReadonlyArray<{ readonly frame: Target.NavigableId; readonly document: Target.DocumentId }> => {
  const documents: Array<{ readonly frame: Target.NavigableId; readonly document: Target.DocumentId }> = []
  if (state.status._tag === "Open") documents.push({ frame: page.id, document: state.status.document.id })
  for (const frame of state.frames) {
    if (Option.isSome(frame.document)) documents.push({ frame: frame.id, document: frame.document.value })
  }
  return documents
}

/**
 * Runs `self` with the animations of every document of the page stopped (the engine's `animationsStop`), and
 * resumes them however it exits. Stopping them can add frames, as one an end event's handler attaches, and the
 * page reports them before the browser's events about them arrive, so each stopped document answers with the
 * count of its child frames with animations to stop (a frame still loading has none), and preparation waits, within the operation's deadline, until the page's state holds that
 * many frames with a document under each stopped document's frame, stopping each document new to it, before
 * `self` runs. A document that has gone has nothing to resume, and a resumption that fails, or that the page
 * doesn't answer within 5 seconds, leaves the capture's own result as it is.
 */
const animationsStopped = <A, E>(
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  operation: string,
  record: Operation.Record,
  self: Effect.Effect<A, E>
): Effect.Effect<A, E | Page.PageError | Target.TargetGone | Deadline.Timeout> => {
  const token = record.id
  return Effect.acquireUseRelease(
    // Each stopped document, with the child frame count it answered; it is here from before its stop is sent, so
    // a stop cut short is undone on release too
    Effect.sync(() => new Map<Target.DocumentId, number>()),
    (stopped) => {
      const stop = (document: Target.DocumentId) =>
        Runtime.sendToDocument(runtime, page, document, { op: "animationsStop", token }, record.id).pipe(
          Effect.mapError(failed(operation, record)),
          (stopping) =>
            record.bound(stopping, () => Option.some("The page didn't stop its animations before the deadline")),
          Effect.map((answer) => {
            // A document that has gone has no frames to wait for
            stopped.set(document, Option.isSome(answer) && answer.value._tag === "Animations" ? answer.value.frames : 0)
          })
        )
      const fresh = (state: Model.PageState) =>
        documentsOf(state, page).filter(({ document }) => !stopped.has(document))
      /** Whether the state holds, under each stopped document's frame, as many frames with a document as it has. */
      const known = (state: Model.PageState) =>
        documentsOf(state, page).every(({ document, frame }) => {
          const frames = stopped.get(document)
          return frames === undefined ||
            state.frames.filter((each) => each.parent === frame && Option.isSome(each.document)).length >= frames
        })
      return Effect.gen(function*() {
        while (true) {
          const state = yield* page.state.get
          const next = fresh(state)
          if (next.length > 0) {
            for (const { document } of next) stopped.set(document, 0)
            yield* Effect.forEach(next, ({ document }) => stop(document), { concurrency: "unbounded", discard: true })
            continue
          }
          if (known(state)) break
          const changed = yield* page.state.changes.pipe(
            Stream.filter((state) => fresh(state).length > 0 || known(state)),
            Stream.runHead,
            BrowserClock.until(record.budget.at)
          )
          if (Option.isNone(changed)) {
            return yield* Effect.fail(
              record.timeout(Option.some("The browser didn't report the page's frames before the deadline"))
            )
          }
        }
        return yield* self
      })
    },
    (stopped) =>
      Effect.forEach(
        stopped.keys(),
        (document) =>
          Runtime.sendToDocument(runtime, page, document, { op: "animationsResume", token }, record.id).pipe(
            BrowserClock.timeoutOption(5000),
            Effect.ignore
          ),
        { concurrency: "unbounded", discard: true }
      ).pipe(Operation.detached)
  )
}

/**
 * Covers what each locator matches with a box of `color`, in its frame's document, adding each document drawn in
 * to `documents`. A locator that matches nothing masks nothing: a mask isn't a target.
 */
const drawMasks = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  masks: ReadonlyArray<Locator.ReadonlyLocator>,
  color: string,
  token: string,
  documents: Set<Target.DocumentId>,
  operation: string,
  record: Operation.Record
): Effect.Effect<void, Page.PageError | Target.TargetGone | Deadline.Timeout> =>
  Effect.forEach(masks, (locator) =>
    Effect.gen(function*() {
      if (!(locator instanceof LocatorImpl.LocatorImpl) || locator.owner.page.id !== page.id) {
        return yield* Effect.die(new Error("Page.screenshot: a mask's locator belongs to another page"))
      }
      const answer = yield* Runtime.sendRouted(
        runtime,
        page,
        { op: "mask", steps: locator.steps, color, token },
        record.id,
        record.budget.at,
        // Owned before the request can draw, so a capture cut short before the reply still removes its boxes
        (document) => documents.add(document)
      ).pipe(Effect.mapError(failed(operation, record)))
      const response = answer.response
      if (response._tag === "Masked") return
      if (response._tag === "InvalidColor") {
        return yield* Effect.fail(invalid(operation, record.id, "maskColor", "a CSS color", `${color} isn't one`))
      }
      if (response._tag === "NoMatch" || response._tag === "StaleRef") return
      return yield* Effect.fail(
        invalid(
          operation,
          record.id,
          "mask",
          "locators of the page",
          (preset) => `${locator.diagnosticDescription[preset]}: the engine answered ${response._tag}`
        )
      )
    }), { discard: true })

/**
 * Adopts a stylesheet of `css` into every document of the page and each of its open shadow roots, adding each
 * document to `documents` before the request is sent, so a capture cut short before the reply still removes it. A
 * document that went before it answered took nothing with it.
 */
const applyStyle = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  css: string,
  caret: boolean,
  token: string,
  documents: Set<Target.DocumentId>,
  operation: string,
  record: Operation.Record
): Effect.Effect<void, Page.PageError | Target.TargetGone | Deadline.Timeout> =>
  Effect.gen(function*() {
    const state = yield* page.state.get
    const all = [
      ...(state.status._tag === "Open" ? [state.status.document.id] : []),
      ...state.frames.flatMap((frame) => Option.toArray(frame.document))
    ]
    yield* Effect.forEach(all, (document) =>
      Effect.gen(function*() {
        documents.add(document)
        const answer = yield* Runtime.sendToDocument(
          runtime,
          page,
          document,
          { op: "style", css, caret, token },
          record.id
        )
          .pipe(Effect.mapError(failed(operation, record)))
        if (Option.isNone(answer) || answer.value._tag === "Styled") return
        return yield* Effect.die(new Error(`Page.screenshot: the engine answered ${answer.value._tag} to a style`))
      }), { discard: true, concurrency: "unbounded" })
  })

/**
 * Removes a capture's masks and stylesheet from every document it may have put them in; a document that went took
 * them with it. One that doesn't answer within 5 seconds keeps them, and the capture's own result stays as it is.
 */
const removeDrawings = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  token: string,
  documents: ReadonlySet<Target.DocumentId>,
  id: Diagnostics.OperationId
): Effect.Effect<void> =>
  Effect.forEach(
    documents,
    (document) =>
      Runtime.sendToDocument(runtime, page, document, { op: "unmask", token }, id).pipe(
        Effect.andThen(Runtime.sendToDocument(runtime, page, document, { op: "unstyle", token }, id)),
        // Interruptible inside the release, so the bound can end it
        Effect.interruptible,
        BrowserClock.timeoutOption(5000),
        Effect.ignore
      ),
    { discard: true, concurrency: "unbounded" }
  ).pipe(
    // Removing them is cleanup, which no operation's deadline ends
    Operation.detached
  )

/** The part of the page's document its viewport shows, in CSS pixels, scrollbars excluded. */
const viewportBox = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  operation: string,
  record: Operation.Record
): Effect.Effect<Box, Page.PageError | Target.TargetGone | Deadline.Timeout> =>
  Effect.gen(function*() {
    const state = yield* page.state.get
    const answer = state.status._tag === "Open"
      ? yield* Runtime.sendToDocument(runtime, page, state.status.document.id, { op: "viewport" }, record.id).pipe(
        Effect.mapError(failed(operation, record))
      )
      : Option.none()
    if (Option.isNone(answer)) {
      return yield* Effect.fail(
        invalid(operation, record.id, "area", "a page whose document is there", "its document went")
      )
    }
    if (answer.value._tag !== "Viewport") {
      return yield* Effect.die(new Error(`Page.screenshot: the engine answered ${answer.value._tag} to a viewport`))
    }
    return answer.value.rect
  })

/** Distinguishes each capture's masks and stylesheet from another's in the same document. */
let capturesDrawn = 0

/** Hides the caret in every element, over any `caret-color` the page sets. */
const hideCaret = "*, *::before, *::after { caret-color: transparent !important; }"

/** `page.screenshot`. */
export const screenshot = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  options: Page.ControlScreenshotOptions | undefined
): Effect.Effect<Uint8Array, Page.PageError | Target.TargetGone | Deadline.Timeout> => {
  const operation = "Page.screenshot"
  const area = options?.area ?? "viewport"
  const areaName = typeof area === "string" ? area : area.element !== undefined ? "element" : "clip"
  const format = options?.format ?? "png"
  const animations = options?.animations ?? "allow"
  return Effect.gen(function*() {
    const record = yield* Operation.record
    const id = record.id
    const quality = options?.quality
    const validQuality = quality !== undefined && Number.isInteger(quality) && quality >= 0 && quality <= 100
    if (format !== "png" && format !== "jpeg" && format !== "webp") {
      return yield* Effect.fail(
        invalid(operation, id, "format", "\"png\", \"jpeg\", or \"webp\"", `${String(format)} isn't one`)
      )
    }
    if (format !== "png" && !validQuality) {
      return yield* Effect.fail(
        invalid(
          operation,
          id,
          "quality",
          `a ${format === "jpeg" ? "JPEG" : "WebP"} quality, an integer from 0 through 100`,
          `${quality} isn't one`
        )
      )
    }
    const caret = options?.caret ?? "hide"
    if (caret !== "hide" && caret !== "initial") {
      return yield* Effect.fail(invalid(operation, id, "caret", `"hide" or "initial"`, `${String(caret)} isn't one`))
    }
    const css = [caret === "hide" ? hideCaret : "", options?.style ?? ""].filter((each) => each !== "").join("\n")
    const masks = options?.mask ?? []
    const beyondViewport = options?.beyondViewport ?? true
    if (beyondViewport !== true && beyondViewport !== false) {
      return yield* Effect.fail(
        invalid(operation, id, "beyondViewport", "true or false", `${String(beyondViewport)} isn't one`)
      )
    }
    if (!beyondViewport && area === "fullPage") {
      return yield* Effect.fail(
        invalid(
          operation,
          id,
          "beyondViewport",
          "true for a full-page capture",
          "a full page extends beyond the viewport, and a capture doesn't resize it"
        )
      )
    }
    if (options?.checks !== undefined && areaName !== "element") {
      return yield* Effect.fail(
        invalid(
          operation,
          id,
          "checks",
          "checks only with an element area",
          `a ${areaName} capture has no element to wait for`
        )
      )
    }
    const frames = options?.checks?.stable
    if (typeof frames === "object" && !(Number.isInteger(frames.frames) && frames.frames > 0)) {
      return yield* Effect.fail(
        invalid(operation, id, "checks", "stable frames that are a positive integer", `${frames.frames} isn't one`)
      )
    }
    const checks = captureChecks(options?.checks)
    const clipScale = typeof area !== "string" && area.clip !== undefined ? area.clip.scale ?? 1 : 1
    if (!(typeof clipScale === "number" && clipScale > 0 && Number.isFinite(clipScale))) {
      return yield* Effect.fail(
        invalid(operation, id, "area", "a clip scale that is a positive, finite number", `${clipScale} isn't one`)
      )
    }
    const wholeClip = Effect.gen(function*() {
      if (typeof area !== "string" && area.clip !== undefined) {
        const { height, width, x, y } = area.clip
        if (!(width > 0 && height > 0 && Number.isFinite(x) && Number.isFinite(y))) {
          return yield* Effect.fail(
            invalid(operation, id, "area", "a clip with a positive width and height", `${width}×${height} isn't one`)
          )
        }
        return Option.some<Box>({ x, y, width, height })
      }
      if (typeof area !== "string" && area.element !== undefined) {
        const locator = area.element
        if (!(locator instanceof LocatorImpl.LocatorImpl) || locator.owner.page.id !== page.id) {
          return yield* Effect.die(new Error("Page.screenshot: the element's locator belongs to another page"))
        }
        const box = yield* elementBox(runtime, page, locator, checks, operation, record).pipe(
          Effect.mapError(failed(operation, record))
        )
        if (Page.isPageError(box)) return yield* Effect.fail(box)
        if (Option.isNone(box)) {
          return yield* Effect.fail(
            invalid(operation, id, "area", "an element in a frame that is there", "a frame on its way went")
          )
        }
        // An element with no width or height has nothing to capture, so it's refused here rather than left to each
        // browser: Chromium and Firefox reject an empty clip, and WebKit captures 1 px
        const { height, width } = box.value
        if (!(width > 0 && height > 0)) {
          return yield* Effect.fail(
            invalid(
              operation,
              id,
              "area",
              "an element with a positive width and height",
              (preset) => `${locator.diagnosticDescription[preset]} is ${width}×${height}`
            )
          )
        }
        // The element's measured box, unlike a caller's clip, which is captured as given
        return Option.map(box, enclosing)
      }
      return Option.none<Box>()
    })
    // Cut to the part of the page the viewport shows, once for every backend, so each adapter takes a clip as ever
    const areaClip = beyondViewport ? wholeClip : Effect.gen(function*() {
      const whole = yield* wholeClip
      if (Option.isNone(whole)) return whole
      const view = yield* viewportBox(runtime, page, operation, record)
      const box = whole.value
      const left = Math.max(box.x, view.x)
      const top = Math.max(box.y, view.y)
      const right = Math.min(box.x + box.width, view.x + view.width)
      const bottom = Math.min(box.y + box.height, view.y + view.height)
      if (!(right > left && bottom > top)) {
        return yield* Effect.fail(
          invalid(
            operation,
            id,
            "area",
            "an area the viewport shows part of, with beyondViewport false",
            `${box.width}×${box.height} at (${box.x}, ${box.y}) is wholly outside the viewport's ${view.width}×${view.height} at (${view.x}, ${view.y})`
          )
        )
      }
      return Option.some<Box>({ x: left, y: top, width: right - left, height: bottom - top })
    })
    // After the style, which can start transitions, and before the element is measured and the masks are drawn,
    // so its box and theirs are where the capture shows them
    const still = <A, E>(self: Effect.Effect<A, E>) =>
      animations === "disabled" ? animationsStopped(runtime, page, operation, record, self) : self
    const capture = masks.length === 0 && css === ""
      ? still(Effect.flatMap(areaClip, (clip) => shoot(clip)))
      : Effect.suspend(() => {
        const token = `${id}:${++capturesDrawn}`
        return Effect.acquireUseRelease(
          Effect.sync(() => new Set<Target.DocumentId>()),
          (documents) =>
            Effect.gen(function*() {
              // The style first, since it can move what the element's box and the masks are measured from
              if (css !== "") {
                yield* applyStyle(runtime, page, css, caret === "hide", token, documents, operation, record)
              }
              return yield* still(Effect.gen(function*() {
                const clip = yield* areaClip
                yield* drawMasks(
                  runtime,
                  page,
                  masks,
                  options?.maskColor ?? "#FF00FF",
                  token,
                  documents,
                  operation,
                  record
                )
                return yield* shoot(clip)
              }))
            }),
          (documents) => removeDrawings(runtime, page, token, documents, id)
        )
      })
    const shoot = Effect.fnUntraced(function*(clip: Option.Option<Box>) {
      const captureOptions: Adapter.ScreenshotOptions = {
        format,
        quality: format !== "png" && quality !== undefined ? Option.some(quality) : Option.none(),
        clip,
        ...(beyondViewport ? {} : { clipToViewport: true }),
        fullPage: area === "fullPage",
        scale: options?.scale ?? "device",
        clipScale,
        omitBackground: format !== "jpeg" && (options?.omitBackground ?? false)
      }
      record.markSent()
      return yield* runtime.model.adapter.screenshot(page.id, captureOptions).pipe(
        // A capture the browser refuses, such as one taller than Firefox can take, names the area
        Effect.mapError((error) =>
          error._tag === "AdapterError" &&
            (error.reason._tag === "CaptureInvalidated" || error.reason._tag === "InvalidInput")
            ? pageError(operation, error.reason, id)
            : failed(operation, record)(Runtime.fromAdapter(error, id, runtime.backend))
        ),
        (capturing) =>
          record.bound(capturing, () => Option.some("The browser didn't finish the capture before the deadline"))
      )
    })
    const guard = runtime.model.adapter.captureGuard
    return yield* (guard === undefined ? capture : guard.run(page.id, capture).pipe(
      Effect.mapError((error) =>
        error._tag === "AdapterError"
          ? error.reason._tag === "CaptureInvalidated"
            ? pageError(operation, error.reason, id)
            : failed(operation, record)(Runtime.fromAdapter(error, id, runtime.backend))
          : error
      )
    ))
  }).pipe(
    Effect.raceFirst(Runtime.pageEnded(page)),
    Operation.named(operation, {
      attributes: {
        "browser.page.id": page.id,
        "browser.screenshot.area": areaName,
        "browser.screenshot.animations": animations,
        "browser.screenshot.format": format,
        "browser.screenshot.scale": options?.scale ?? "device"
      }
    })
  )
}

/** Paper sizes by name, in inches: ANSI by its inches, ISO by its millimetres. */
const papers = {
  letter: { width: 8.5, height: 11 },
  legal: { width: 8.5, height: 14 },
  tabloid: { width: 11, height: 17 },
  a3: { width: 297 / 25.4, height: 420 / 25.4 },
  a4: { width: 210 / 25.4, height: 297 / 25.4 },
  a5: { width: 148 / 25.4, height: 210 / 25.4 }
} as const

/** A length in inches. */
const inches = (length: Page.Length): number => {
  switch (length.unit) {
    case "in":
      return length.value
    case "cm":
      return length.value / 2.54
    case "mm":
      return length.value / 25.4
    case "px":
      return length.value / 96
  }
}

/** `pdf`'s options, checked, as the adapter takes them. */
const pdfSettings = (
  operation: string,
  id: Diagnostics.OperationId,
  options: Page.PdfOptions | undefined
): Effect.Effect<Adapter.PdfOptions, Page.PageError> => {
  const paper = options?.paper ?? "letter"
  const size = typeof paper === "string"
    ? papers[paper]
    : { width: inches(paper.width), height: inches(paper.height) }
  if (!(size.width > 0 && size.height > 0)) {
    return Effect.fail(invalid(operation, id, "paper", "a positive width and height", "It has none"))
  }
  const scale = options?.scale ?? 1
  if (!(scale >= 0.1 && scale <= 2)) {
    return Effect.fail(invalid(operation, id, "scale", "a factor from 0.1 to 2", `${scale} isn't one`))
  }
  if (options?.outline === true && options.tagged !== true) {
    return Effect.fail(
      invalid(operation, id, "outline", "a tagged PDF (`tagged: true`)", "The outline is built from the tags")
    )
  }
  const margin = (length: Page.Length | undefined) => length === undefined ? 0 : inches(length)
  const margins = options?.margins
  return Effect.succeed({
    landscape: options?.landscape ?? false,
    printBackground: options?.background ?? false,
    scale,
    paperWidth: size.width,
    paperHeight: size.height,
    margins: {
      top: margin(margins?.top),
      bottom: margin(margins?.bottom),
      left: margin(margins?.left),
      right: margin(margins?.right)
    },
    pageRanges: Option.fromUndefinedOr(options?.pageRanges),
    header: Option.fromUndefinedOr(options?.header),
    footer: Option.fromUndefinedOr(options?.footer),
    preferCssPageSize: options?.preferCssPageSize ?? false,
    tagged: options?.tagged ?? false,
    outline: options?.outline ?? false,
    waitForFonts: options?.waitForFonts ?? true
  })
}

/** `page.pdf`. */
export const pdf = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  options: Page.PdfOptions | undefined
): Effect.Effect<Uint8Array, Page.PageError | Target.TargetGone | Deadline.Timeout> => {
  const operation = "Page.pdf"
  return Effect.gen(function*() {
    const record = yield* Operation.record
    const settings = yield* pdfSettings(operation, record.id, options)
    record.markSent()
    return yield* runtime.model.adapter.pdf(page.id, settings).pipe(
      Effect.mapError((error) => failed(operation, record)(Runtime.fromAdapter(error, record.id, runtime.backend))),
      (printing) => record.bound(printing, () => Option.some("The browser didn't finish printing before the deadline"))
    )
  }).pipe(
    Effect.raceFirst(Runtime.pageEnded(page)),
    Operation.named(operation, { attributes: { "browser.page.id": page.id } })
  )
}

/**
 * `page.pdfStream`: the print is the operation, under its deadline; the chunks are read as the stream is pulled,
 * and what the browser holds of the document is released when the stream ends, fails, or is interrupted.
 */
export const pdfStream = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  options: Page.PdfOptions | undefined
): Stream.Stream<Uint8Array, Page.PageError | Target.TargetGone | Deadline.Timeout> => {
  const operation = "Page.pdfStream"
  return Stream.unwrap(
    Effect.gen(function*() {
      const record = yield* Operation.record
      const id = record.id
      const settings = yield* pdfSettings(operation, id, options)
      record.markSent()
      const fail = (error: Adapter.AdapterError | Deadline.Timeout) =>
        failed(operation, record)(Runtime.fromAdapter(error, id, runtime.backend))
      const chunks = yield* runtime.model.adapter.pdfStream(page.id, settings).pipe(
        Effect.mapError(fail),
        (printing) =>
          record.bound(printing, () => Option.some("The browser didn't finish printing before the deadline"))
      )
      return Stream.mapError(chunks, fail)
    }).pipe(
      Effect.raceFirst(Runtime.pageEnded(page)),
      Operation.named(operation, { attributes: { "browser.page.id": page.id } })
    )
  )
}
