/**
 * Captures: a page's options mapped onto the contract's. A screenshot's area is the
 * viewport, the full page, a clip in the document's CSS pixels, or an element's box, which the engine measures in
 * its frame and each iframe's origin carries into the page's document. A PDF's paper and margins are inches.
 * What a backend can't do fails with `Unsupported`, from the adapter.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import * as Locator from "../Locator.ts"
import * as Page from "../Page.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as LocatorImpl from "./locator.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Runtime from "./runtime.ts"

const pageError = (operation: string, reason: Page.PageErrorReason, id: Diagnostics.OperationId) =>
  new Page.PageError({ operation, reason, diagnostics: Operation.diagnostics(id) })

const invalid = (operation: string, id: Diagnostics.OperationId, input: string, expected: string, hint: string) =>
  pageError(operation, new Reason.InvalidInput({ input, expected, hint }), id)

/** A failure to reach the engine or the adapter, as the page's errors say it. */
const failed = (operation: string, record: Operation.Record) => (failure: Runtime.SendFailure) =>
  failure._tag === "Gone"
    ? failure.error
    : failure._tag === "Reason"
    ? pageError(operation, failure.reason, record.id)
    : record.timeout(Option.some("The page didn't answer before the deadline"))

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/**
 * An element's box in the page's document, in CSS pixels: its box in its frame's viewport, each iframe's origin
 * added, and the page's scroll offset.
 */
const elementBox = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  locator: LocatorImpl.LocatorImpl,
  operation: string,
  id: Diagnostics.OperationId,
  at: Operation.Budget["at"]
): Effect.Effect<Option.Option<Box> | Page.PageError, Runtime.SendFailure> =>
  Effect.gen(function*() {
    const answer = yield* Runtime.sendRouted(runtime, page, { op: "rect", steps: locator.steps }, id, at)
    const response = answer.response
    // A capture never waits: the element is there now, or the capture says why it isn't (QUIRKS.md, Q126)
    if (response._tag === "NoMatch") {
      return new Page.PageError({
        operation,
        reason: new Locator.NoMatch({
          hint: `${locator.description}: a capture never waits, and Expect waits for what it expects`
        }),
        diagnostics: Operation.diagnostics(id)
      })
    }
    if (response._tag === "Strict") {
      return new Page.PageError({
        operation,
        reason: new Locator.StrictViolation({
          count: response.count,
          candidates: response.candidates,
          suggestions: [],
          hint: `${response.count} elements match ${locator.description}, and a capture needs exactly one`
        }),
        diagnostics: Operation.diagnostics(id)
      })
    }
    if (response._tag !== "Rect") {
      const why = response._tag === "StaleRef"
        ? `its ref is stale (${response.why})`
        : `the engine answered ${response._tag}`
      return invalid(
        operation,
        id,
        "area",
        "a locator that matches one element",
        `${locator.description}: ${why}; a capture never waits, and Expect waits for what it expects`
      )
    }
    let x = response.rect.x
    let y = response.rect.y
    let scroll = response.scroll
    for (const hop of [...answer.routed.hops].reverse()) {
      const frame = yield* Runtime.sendToDocument(runtime, page, hop.document, {
        op: "frame",
        steps: hop.steps,
        scroll: false,
        point: null
      }, id)
      if (Option.isNone(frame) || frame.value._tag !== "Frame") return Option.none()
      x += frame.value.origin.x
      y += frame.value.origin.y
      scroll = frame.value.scroll
    }
    return Option.some({ x: x + scroll.x, y: y + scroll.y, width: response.rect.width, height: response.rect.height })
  })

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
          `${locator.description}: the engine answered ${response._tag}`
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
  return Effect.gen(function*() {
    const record = yield* Operation.record
    const id = record.id
    const budget = record.budget
    const quality = options?.quality
    const validQuality = quality !== undefined && Number.isInteger(quality) && quality >= 0 && quality <= 100
    if (format === "jpeg" && !validQuality) {
      return yield* Effect.fail(
        invalid(operation, id, "quality", "a JPEG quality from 0 to 100", `${quality} isn't one`)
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
        const box = yield* elementBox(runtime, page, locator, operation, id, budget.at).pipe(
          Effect.mapError(failed(operation, record))
        )
        if (Page.isPageError(box)) return yield* Effect.fail(box)
        if (Option.isNone(box)) {
          return yield* Effect.fail(
            invalid(operation, id, "area", "an element in a frame that is there", "a frame on its way went")
          )
        }
        return box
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
    const capture = masks.length === 0 && css === ""
      ? Effect.flatMap(areaClip, (clip) => shoot(clip))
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
            }),
          (documents) => removeDrawings(runtime, page, token, documents, id)
        )
      })
    const shoot = Effect.fnUntraced(function*(clip: Option.Option<Box>) {
      const captureOptions: Adapter.ScreenshotOptions = {
        format,
        quality: format === "jpeg" && quality !== undefined ? Option.some(quality) : Option.none(),
        clip,
        fullPage: area === "fullPage",
        scale: options?.scale ?? "device",
        clipScale,
        omitBackground: options?.omitBackground ?? false
      }
      record.markSent()
      return yield* runtime.model.adapter.screenshot(page.id, captureOptions).pipe(
        Effect.mapError((error) =>
          error._tag === "AdapterError" && error.reason._tag === "CaptureInvalidated"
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

/** `page.pdf`. */
export const pdf = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  options: Page.PdfOptions | undefined
): Effect.Effect<Uint8Array, Page.PageError | Target.TargetGone | Deadline.Timeout> => {
  const operation = "Page.pdf"
  return Effect.gen(function*() {
    const record = yield* Operation.record
    const id = record.id
    const paper = options?.paper ?? "letter"
    const size = typeof paper === "string"
      ? papers[paper]
      : { width: inches(paper.width), height: inches(paper.height) }
    if (!(size.width > 0 && size.height > 0)) {
      return yield* Effect.fail(invalid(operation, id, "paper", "a positive width and height", "It has none"))
    }
    const scale = options?.scale ?? 1
    if (!(scale >= 0.1 && scale <= 2)) {
      return yield* Effect.fail(invalid(operation, id, "scale", "a factor from 0.1 to 2", `${scale} isn't one`))
    }
    const margin = (length: Page.Length | undefined) => length === undefined ? 0 : inches(length)
    const margins = options?.margins
    record.markSent()
    return yield* runtime.model.adapter.pdf(page.id, {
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
      preferCssPageSize: options?.preferCssPageSize ?? false
    }).pipe(
      Effect.mapError((error) => failed(operation, record)(Runtime.fromAdapter(error, id, runtime.backend))),
      (printing) => record.bound(printing, () => Option.some("The browser didn't finish printing before the deadline"))
    )
  }).pipe(
    Effect.raceFirst(Runtime.pageEnded(page)),
    Operation.named(operation, { attributes: { "browser.page.id": page.id } })
  )
}
