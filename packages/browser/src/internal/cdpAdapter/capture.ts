/**
 * What a page looks like on CDP: screenshots, PDFs, the browser's accessibility tree and a screencast of its
 * frames.
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as Accessibility from "../../cdp/Accessibility.ts"
import * as DOM from "../../cdp/DOM.ts"
import * as Emulation from "../../cdp/Emulation.ts"
import * as IO from "../../cdp/IO.ts"
import * as Page from "../../cdp/Page.ts"
import * as Runtime from "../../cdp/Runtime.ts"
import * as L1Page from "../../Page.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Reason from "../../Reason.ts"
import type * as L1Target from "../../Target.ts"
import type * as VideoWriter from "../../VideoWriter.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as BrowserClock from "../browserClock.ts"
import * as Operation from "../operation.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as Video from "../video.ts"
import * as VideoOptions from "../videoOptions.ts"
import { attachSide } from "./declare.ts"
import * as Evaluation from "./evaluation.ts"
import * as LeftOfPage from "./leftOfPage.ts"
import {
  type CaptureGuard,
  downloadDirectory,
  type PageEntry,
  pageOf,
  reportingGone,
  type State,
  type TargetEntry
} from "./state.ts"

interface Guard {
  readonly check: Effect.Effect<void, Adapter.AdapterError>
  readonly reply: (received: number) => void
  /** Once the native capture is sent: done when its background is reset and the page's permit released */
  readonly sent: (freed: Effect.Effect<void>) => void
}
const CurrentGuard = Context.Reference<Guard | undefined>("strider/internal/captureGuard", {
  defaultValue: () => undefined
})

/** Install in the event worker before any document-dependent L1 preparation. */
export const guard = <A, E, R>(
  state: State,
  id: L1Target.NavigableId,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | Adapter.AdapterError, R> =>
  Effect.gen(function*() {
    yield* pageOf(state, id)
    const invalidated = yield* Deferred.make<never, Adapter.AdapterError>()
    let reply: number | undefined
    let failure: Adapter.AdapterError | undefined
    let freed: Effect.Effect<void> | undefined
    let registration!: CaptureGuard
    const acquire = state.control.run(Effect.sync(() => {
      registration = {
        page: id,
        document: state.navigables.get(id)?.document?.id,
        replaced: (replacement, received) => {
          if (failure !== undefined || (reply !== undefined && reply < received)) return
          // A page without an initial document cannot yet supply document-dependent geometry.
          if (registration.document === undefined) return
          failure = new Adapter.AdapterError({
            reason: new L1Page.CaptureInvalidated({
              document: registration.document,
              replacement,
              hint:
                "Navigation replaced the screenshot's document; no retry or repair is attempted, and a dispatched Chromium capture is not canceled"
            })
          })
          Deferred.doneUnsafe(invalidated, Effect.fail(failure))
        }
      }
      state.captures.add(registration)
    }))
    const current: Guard = {
      check: Effect.suspend(() => failure === undefined ? Effect.void : Effect.fail(failure)),
      reply: (received) => {
        reply = received
      },
      sent: (done) => {
        freed = done
      }
    }
    return yield* Effect.acquireUseRelease(
      acquire,
      () =>
        effect.pipe(
          Effect.provideService(CurrentGuard, current),
          Effect.raceFirst(Deferred.await(invalidated)),
          // An invalidation that interrupts a sent capture returns, like the capture, only once the page is as the
          // capture found it
          Effect.catch((error) =>
            error === failure && freed !== undefined ? Effect.andThen(freed, Effect.fail(error)) : Effect.fail(error)
          )
        ),
      () =>
        Effect.sync(() => {
          state.captures.delete(registration)
        })
    )
  })

// `Page.getLayoutMetrics` with two deprecated fields of its reply, which generation leaves out. They are in device
// pixels, where `cssLayoutViewport` is the same viewport rounded to whole CSS pixels. Optional, since only a capture
// that sends a clip needs them.
const getLayoutMetrics = Protocol.command(
  Page.getLayoutMetrics.method,
  undefined,
  Schema.Struct({
    cssLayoutViewport: Page.LayoutViewport,
    cssVisualViewport: Page.VisualViewport,
    cssContentSize: DOM.Rect,
    layoutViewport: Schema.optional(Schema.Struct({ pageX: Schema.Finite, pageY: Schema.Finite })),
    visualViewport: Schema.optional(Schema.Struct({ clientWidth: Schema.Finite }))
  }),
  Page.getLayoutMetrics.traits
)

// Renderer commands wait behind tracked navigation processing; frameNavigated alone can precede
// browser-side frame activation checked by screenshot and screencast acquisition. This single read
// adds renderer/style/layout work within the existing deadline and can fail or exhaust it before
// capture dispatch. It is interruptible, not an activation lease across another navigation.
const layoutMetrics = (session: ProtocolClient.Session) => Kit.protocol(getLayoutMetrics().pipe(Protocol.on(session)))

/**
 * How far the page's origin, where `scrollX` and `scrollY` are 0, is from the left and top edges of the area the page
 * can scroll over, in CSS pixels. A capture's clip and `cssContentSize` are measured from those edges, every other
 * rectangle here from the origin. The two differ where a page scrolls to negative coordinates, as a right-to-left page
 * wider than its viewport does. `undefined` where the reply lacks a field this is read from.
 */
const originFromEdge = (
  { cssVisualViewport: css, layoutViewport, visualViewport }: Effect.Success<ReturnType<typeof layoutMetrics>>
): { readonly x: number; readonly y: number } | undefined => {
  if (layoutViewport === undefined || visualViewport === undefined) return undefined
  // CSS pixels per pixel of the deprecated fields
  const scale = css.clientWidth / visualViewport.clientWidth
  // The deprecated layout viewport is measured from the edges, and the visual viewport less its offset from the origin.
  // Chromium floors the former to whole device pixels, so their difference is the distance less a fraction of a pixel.
  const axis = (fromEdge: number, fromOrigin: number) => {
    const devicePixels = fromOrigin / scale
    // An axis that scrolls to negative offsets goes no further than the origin, give or take a pixel of snapping
    if (devicePixels > 1.5) return 0
    // The CSS values are 32-bit floats, so their error grows with the distance scrolled: millions of pixels from the
    // edge, the result can be up to about a pixel off
    const tolerance = Math.min(0.5, 0.01 + Math.abs(devicePixels) * 2 ** -22)
    return Math.max(0, Math.ceil(fromEdge - devicePixels - tolerance)) * scale
  }
  return {
    x: axis(layoutViewport.pageX, css.pageX - css.offsetX),
    y: axis(layoutViewport.pageY, css.pageY - css.offsetY)
  }
}

const contains = (area: DOM.Rect, clip: DOM.Rect): boolean =>
  clip.x >= area.x && clip.y >= area.y &&
  clip.x + clip.width <= area.x + area.width && clip.y + clip.height <= area.y + area.height

const visualBounds = (viewport: Page.VisualViewport): DOM.Rect => ({
  x: viewport.pageX,
  y: viewport.pageY,
  width: viewport.clientWidth,
  height: viewport.clientHeight
})

const captureAxis = (
  start: number,
  size: number,
  areaStart: number,
  areaSize: number,
  pixelsPerCssPixel: number,
  needsExpansion: boolean
): readonly [start: number, size: number] | undefined => {
  const areaEnd = areaStart + areaSize
  const inside = Math.max(start, areaStart)
  if (!(Math.min(start + size, areaEnd) > inside)) return undefined
  if (!needsExpansion) return [start, size]
  // Expand to one output pixel and move inward at the far edge.
  const expanded = Math.min(1 / pixelsPerCssPixel, areaSize)
  if (Math.round(expanded * pixelsPerCssPixel) < 1) return undefined
  return [Math.min(inside, areaEnd - expanded), expanded]
}

/** Chromium can leave a capture unanswered when a requested side rounds to zero image pixels. */
const captureClip = (clip: DOM.Rect, area: DOM.Rect, pixelsPerCssPixel: number): DOM.Rect | undefined => {
  const expandWidth = Math.round(clip.width * pixelsPerCssPixel) < 1
  const expandHeight = Math.round(clip.height * pixelsPerCssPixel) < 1
  if (!expandWidth && !expandHeight) return clip
  // A clip needing expansion must intersect the capture area on both axes.
  const horizontal = captureAxis(clip.x, clip.width, area.x, area.width, pixelsPerCssPixel, expandWidth)
  const vertical = captureAxis(clip.y, clip.height, area.y, area.height, pixelsPerCssPixel, expandHeight)
  if (horizontal === undefined || vertical === undefined) return undefined
  const [x, width] = horizontal
  const [y, height] = vertical
  return { x, y, width, height }
}

/**
 * Sends `command` from a fiber of the connection's, which runs `free` once the command settles or `superseded` ends,
 * so the caller's interruption or deadline can't end the wait that holds a permit. The command keeps the caller's
 * settings, such as `TraceProtocolCommands`, but not its operation's record or deadline (`Operation.detached`), nor
 * its `Protocol.CommandTimeout`, which the operation's deadline replaces: a command with no deadline of its own waits
 * under the connection's. Call it uninterruptibly, with the region's `restore`. Returns the command's outcome, for the
 * caller to await. The exception is a connection already closing, which runs no more fibers: the command runs in its
 * caller, so interrupting the caller runs `free` before the answer.
 */
const sendHolding = Effect.fnUntraced(function*<A>(
  state: State,
  command: Effect.Effect<A, Protocol.ProtocolError>,
  restore: <X, E, Y>(effect: Effect.Effect<X, E, Y>) => Effect.Effect<X, E, Y>,
  free: Effect.Effect<void>,
  superseded: Effect.Effect<void> = Effect.never,
  sent?: () => void
) {
  const settled = yield* Deferred.make<A, Protocol.ProtocolError>()
  // The connection's fibers have the connection's context, so the command takes the caller's with it
  const context = Context.omit(Protocol.CommandTimeout)(yield* Effect.context<never>())
  const detached = command.pipe(Operation.detached, Effect.provideContext(context))
  // A connection already tearing down runs no more fibers: its caller waits for the reply itself
  if (state.cleanupScope.state._tag === "Closed") {
    yield* Deferred.done(settled, yield* Effect.exit(restore(detached)))
    yield* free
    return settled
  }
  state.buffer.start(detached.pipe(Effect.onExit((exit) => Deferred.done(settled, exit))))
  sent?.()
  state.buffer.start(
    Effect.raceFirst(Effect.exit(Deferred.await(settled)), superseded).pipe(Effect.ensuring(free))
  )
  return settled
})

/**
 * Chromium copies a capture's image only once a frame it asks for has been presented
 * (`RenderWidgetHostImpl::GetSnapshotFromBrowser`), and a tab behind another presents none, so the capture of a still
 * page can be left unanswered until something else redraws it. A screencast has Chromium take a hidden page's frames,
 * so a page whose context has another tab, a crashed one too, is captured while one runs, a pixel in size. It runs on
 * a second session: on the page's own, Chromium would refuse it beside a screencast of the caller's, and stopping it
 * would stop theirs. It can go once Chromium's default capture no longer waits for presentation.
 *
 * Starts the screencast, where the page needs one, and returns what stops it. Both commands are written and not
 * awaited, since an open dialog can hold their replies: the capture's own reply decides its result.
 */
const holdFrames = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  restore: <X, E, Y>(effect: Effect.Effect<X, E, Y>) => Effect.Effect<X, E, Y>
) {
  const target = page.target
  // Chromium's tabs, not the pages Strider can drive: a crashed tab stays in front of this one until it is closed
  const shared = [...state.openTabs].some(([session, context]) =>
    session !== target.session.key && context === page.context
  )
  // A connection already tearing down runs no more fibers
  const closed = () => state.cleanupScope.state._tag === "Closed"
  if (!shared || closed()) return Effect.void
  let attaching = target.captureSession
  if (attaching === undefined) {
    // The connection's fiber attaches, so a caller that stops waiting leaves the session for the next capture
    const attached = target.captureSession = Deferred.makeUnsafe<ProtocolClient.Session | undefined>()
    state.buffer.start(
      attachSide(state, target).pipe(
        Effect.flatMap((session) => Deferred.succeed(attached, session)),
        Effect.ignore,
        Effect.ensuring(Deferred.succeed(attached, undefined))
      )
    )
    attaching = attached
  }
  const side = yield* restore(Deferred.await(attaching))
  if (side === undefined) {
    target.captureSession = undefined
    return Effect.void
  }
  const write = <M extends string, P>(command: Protocol.Command<M, P, void>) =>
    Effect.suspend(() => {
      if (closed()) return Effect.void
      const written = Deferred.makeUnsafe<void>()
      state.buffer.start(
        side.sendOrdered([command], () => Deferred.doneUnsafe(written, Exit.void)).pipe(
          Effect.ignore,
          Effect.ensuring(Deferred.done(written, Exit.void))
        )
      )
      return Deferred.await(written)
    })
  yield* write(Page.startScreencast({ format: "jpeg", quality: 1, maxWidth: 1, maxHeight: 1 }))
  return write(Page.stopScreencast())
})

export const screenshot = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: Adapter.ScreenshotOptions) {
    const page = yield* pageOf(state, id)
    const on = Protocol.on(page.target.session)
    const gone = reportingGone(state, page, true)
    let clip = Option.getOrUndefined(options.clip)
    let scale = options.clipScale
    // The isolated world and image pixels per CSS pixel, read where a clip or CSS pixels need them
    let measured: { readonly realm: L1Target.RealmId; readonly pixelsPerCssPixel: number } | undefined
    let split: LeftOfPage.Split | undefined
    // Whether the caller was interrupted, or ran out of time: nothing more of its capture is sent
    let abandoned = false
    const abandon = Effect.onInterrupt(() =>
      Effect.sync(() => {
        abandoned = true
      })
    )
    const guard = yield* CurrentGuard
    // Chromium applies a capture's clip to the whole page while it captures, so captures of one page that overlap
    // all return the last clip's image. So a page has one capture at a time: a capture takes the page's permit before
    // its layout metrics, and once `Page.captureScreenshot` is sent the permit belongs to that command, not to the
    // caller, which can't take it back: it is released when the command settles (its reply or error, the session's
    // loss, or the protocol's command timeout), or when the page's main document is replaced, since Chromium can
    // leave a replaced document's capture unanswered and captures the replacement with it outstanding.
    const lock = page.captureLock ??= Semaphore.makeUnsafe(1)
    let overridden = false
    let stopHolding: Effect.Effect<void> = Effect.void
    const reset = Effect.suspend(() =>
      overridden ? Emulation.setDefaultBackgroundColorOverride({}).pipe(on, Effect.ignore) : Effect.void
    )
    const native = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        yield* restore(lock.take(1))
        let released = false
        // Done once the screencast is stopped, the background reset and the permit released, whoever released it
        const freed = yield* Deferred.make<void>()
        const release = Effect.suspend(() => {
          if (released) return Effect.void
          released = true
          // Stopped before the next capture can start its own, which Chromium would refuse
          return stopHolding.pipe(
            Effect.andThen(reset),
            Effect.andThen(lock.release(1)),
            Effect.ensuring(Deferred.done(freed, Exit.void))
          )
        }).pipe(Operation.detached)
        let registration: CaptureGuard | undefined
        const unregister = Effect.sync(() => {
          if (registration !== undefined) state.captures.delete(registration)
        })
        return yield* Effect.gen(function*() {
          const fitsViewport = yield* restore(Effect.gen(function*() {
            const metrics = yield* layoutMetrics(page.target.session).pipe(
              gone,
              Effect.catch((error) => {
                const reason = error.reason
                // A terminal metrics error must not overtake an already observed replacement. Metrics are
                // preparation, not the native capture reply; a lost session or unanswered command keeps its error.
                if (
                  guard === undefined || reason._tag !== "Protocol" ||
                  (reason.error.reason._tag !== "Rejected" && reason.error.reason._tag !== "Decode")
                ) {
                  return Effect.fail(error)
                }
                return page.target.session.drainObserved.pipe(
                  Effect.andThen(guard.check),
                  Effect.andThen(Effect.fail(error))
                )
              })
            )
            const viewport = metrics.cssVisualViewport
            const css = options.scale === "css"
            // Rectangles here are measured from the page's origin, as the caller's clip is, until the clip is sent
            let origin = { x: 0, y: 0 }
            if (css || clip !== undefined || options.fullPage) {
              const edge = originFromEdge(metrics)
              if (edge === undefined) {
                return yield* Effect.fail(
                  Kit.undecodable("Page.getLayoutMetrics", "the deprecated layoutViewport and visualViewport")
                )
              }
              origin = edge
            }
            const content = { ...metrics.cssContentSize, x: -origin.x, y: -origin.y }
            let viewportBounds: DOM.Rect | undefined
            if (css || clip !== undefined) {
              const document = state.navigables.get(id)?.document
              if (document === undefined) return yield* Effect.fail(Kit.ended({ _tag: "Page", id }))
              const realm = yield* Evaluation.ensureRealm(state, document.id, {
                _tag: "Isolated",
                name: "__strider_utility__"
              })
              const result = yield* Evaluation.evaluateNow(state, realm, {
                functionDeclaration: "function(){return [devicePixelRatio, innerWidth, innerHeight]}",
                arguments: [],
                awaitPromise: false,
                result: "value",
                userActivation: false
              })
              const [ratio, innerWidth, innerHeight] = result._tag === "Value" && result.value.type === "array"
                ? (result.value.value ?? []).map((entry) => entry.type === "number" ? entry.value : undefined)
                : []
              if (
                typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 ||
                typeof innerWidth !== "number" || !Number.isFinite(innerWidth) ||
                typeof innerHeight !== "number" || !Number.isFinite(innerHeight)
              ) {
                return yield* Effect.fail(
                  Kit.undecodable("Runtime.callFunctionOn", "the viewport size and pixel ratio")
                )
              }
              if (css) scale /= ratio
              measured = { realm, pixelsPerCssPixel: options.clipScale * (css ? 1 : ratio) }
              if (!options.fullPage || clip !== undefined) {
                // CDP's visual viewport excludes classic scrollbars. Add their layout-space gutters in visual
                // viewport coordinates, keeping the visual viewport's origin and bounds under page scaling.
                const layout = metrics.cssLayoutViewport
                const visual = visualBounds(viewport)
                const gutter = (inner: number, client: number) => Math.max(0, inner - client) / viewport.scale
                viewportBounds = {
                  ...visual,
                  width: visual.width + gutter(innerWidth, layout.clientWidth),
                  height: visual.height + gutter(innerHeight, layout.clientHeight)
                }
                if (clip === undefined) {
                  clip = viewportBounds
                } else {
                  const area = options.clipToViewport === true
                    ? visual
                    : contains(viewportBounds, clip)
                    ? viewportBounds
                    : content
                  clip = captureClip(clip, area, measured.pixelsPerCssPixel)
                  if (clip === undefined) {
                    return yield* Effect.fail(
                      new Adapter.AdapterError({
                        reason: new Reason.InvalidInput({
                          input: "area",
                          expected: "a clip with a capturable intersection",
                          hint: "the clip must overlap the capture area, which must fit a pixel on each expanded axis"
                        })
                      })
                    )
                  }
                }
              }
            }
            if (options.fullPage && clip === undefined) {
              clip = content
            }
            // Capturing beyond the viewport would hide scrollbars and reflow the page.
            const fitsViewport = clip !== undefined && contains(viewportBounds ?? visualBounds(viewport), clip)
            if (options.omitBackground && options.format !== "jpeg") {
              overridden = true
              yield* Kit.protocol(
                Emulation.setDefaultBackgroundColorOverride({ color: { r: 0, g: 0, b: 0, a: 0 } }).pipe(on)
              ).pipe(gone)
            }
            yield* page.target.session.drainObserved
            if (guard !== undefined) yield* guard.check
            if (clip !== undefined) clip = { ...clip, x: clip.x + origin.x, y: clip.y + origin.y }
            if (clip !== undefined && clip.x < 0 && measured !== undefined) {
              split = yield* LeftOfPage.split(clip, measured.pixelsPerCssPixel, origin.x)
              // Less than an image pixel left of the page: Chromium would drop a negative `x` altogether
              if (split === undefined) clip = { ...clip, x: 0 }
            }
            return fitsViewport
          }))
          stopHolding = yield* holdFrames(state, page, restore)
          // Registered before the command is written, so a replacement between the two isn't missed
          const replaced = yield* Deferred.make<void>()
          yield* state.control.run(Effect.sync(() => {
            const document = state.navigables.get(id)?.document?.id
            if (document === undefined) return
            registration = {
              page: id,
              document,
              replaced: () => {
                Deferred.doneUnsafe(replaced, Exit.void)
              }
            }
            state.captures.add(registration)
          }))
          const send = (params: Page.CaptureScreenshotParams) =>
            Page.captureScreenshot({ ...params, fromSurface: true }).pipe(on)
          const asked = {
            format: options.format,
            ...(Option.isSome(options.quality) ? { quality: options.quality.value } : {})
          }
          const at = (area: DOM.Rect) => ({ clip: { ...area, scale }, captureBeyondViewport: true })
          const whole = split
          const capture = whole === undefined
            ? send({
              ...asked,
              ...(clip === undefined ? {} : { clip: { ...clip, scale }, captureBeyondViewport: !fitsViewport })
            }).pipe(
              Effect.provideService(ProtocolClient.ReplyReceived, guard?.reply),
              Effect.map(({ data }) => ({ data, part: undefined }))
            )
            : whole.part === undefined
            ? send({ ...asked, ...at(whole.background) }).pipe(
              Effect.provideService(ProtocolClient.ReplyReceived, guard?.reply),
              Effect.map(({ data }) => ({ data, part: undefined }))
            )
            // No reply is marked here: a replacement until the image is drawn invalidates the capture
            : Effect.gen(function*() {
              const { data } = yield* send({ format: "png", ...at(whole.background) })
              // A replaced document has freed the permit, and an abandoned capture has no one to draw it for, so
              // nothing more of this one is sent
              if (abandoned || (yield* Deferred.isDone(replaced))) return { data, part: undefined }
              const part = yield* send({ format: "png", ...at(whole.part!.clip) })
              return { data, part: { data: part.data, column: whole.part!.column } }
            })
          const settled = yield* sendHolding(
            state,
            capture,
            restore,
            unregister.pipe(Effect.ensuring(release)),
            Deferred.await(replaced),
            () => guard?.sent(Deferred.await(freed))
          )
          return { settled, freed }
        }).pipe(Effect.onError(() => Effect.andThen(unregister, release)))
      })
    ).pipe(abandon)
    // A capture that settles returns only once the page is as it found it: its background reset and the permit
    // released. A caller interrupted or out of time leaves that to the fiber holding the permit.
    const settled = Effect.exit(Deferred.await(native.settled)).pipe(
      Effect.tap(() => Deferred.await(native.freed)),
      Effect.flatten
    )
    const captured = yield* Kit.protocol(settled).pipe(
      abandon,
      gone,
      Effect.catch((error) => {
        const reason = error.reason
        // Only a native terminal reply participates: a lost session or an unanswered command retains its error.
        if (
          guard === undefined || (reason._tag !== "Unsupported" && !(reason._tag === "Protocol" &&
            (reason.error.reason._tag === "Rejected" || reason.error.reason._tag === "Decode")))
        ) {
          return Effect.fail(error)
        }
        return page.target.session.drainObserved.pipe(
          Effect.andThen(guard.check),
          Effect.andThen(Effect.fail(error))
        )
      }),
      Effect.mapError((error) => {
        const reason = error.reason
        if (
          reason._tag === "Protocol" && reason.error.reason._tag === "Rejected" &&
          reason.error.reason.method === "Page.captureScreenshot" && reason.error.reason.code === -32000 &&
          reason.error.reason.description === "Unable to capture screenshot"
        ) {
          return new Adapter.AdapterError({
            reason: new Reason.BackendFailure({
              kind: "Rejected",
              method: "Page.captureScreenshot",
              hint: "Chromium returned an empty image",
              cause: reason.error
            })
          })
        }
        return error
      })
    )
    yield* page.target.session.drainObserved
    if (guard !== undefined) yield* guard.check
    if (split?.part !== undefined && measured !== undefined) {
      // A replaced document leaves no part, and its isolated world can't draw: the guard says why
      return yield* LeftOfPage.compose(
        state,
        measured.realm,
        { background: captured.data, part: captured.part?.data ?? "", column: split.part.column },
        options.format,
        // Chromium's own default for a screenshot
        Option.getOrElse(options.quality, () => 80) / 100
      ).pipe(
        Effect.catch((error) =>
          guard === undefined ? Effect.fail(error) : page.target.session.drainObserved.pipe(
            Effect.andThen(guard.check),
            Effect.andThen(Effect.fail(error))
          )
        )
      )
    }
    return yield* Kit.decodeBase64(captured.data, "Page.captureScreenshot")
  }
)

/** `Page.printToPDF`'s settings for a print, once the page's fonts have loaded if the options ask for that. */
const printing = Effect.fnUntraced(function*(state: State, page: PageEntry, options: Adapter.PdfOptions) {
  const session = page.target.session
  if (options.waitForFonts) {
    // A page script that throws from `document.fonts` comes back as `exceptionDetails`, and the page prints without
    // the wait, as `waitForFonts` documents
    yield* Kit.protocol(
      Runtime.evaluate({ expression: Kit.fontsSettled, awaitPromise: true }).pipe(Protocol.on(session))
    ).pipe(reportingGone(state, page, true))
  }
  return {
    landscape: options.landscape,
    printBackground: options.printBackground,
    scale: options.scale,
    paperWidth: options.paperWidth,
    paperHeight: options.paperHeight,
    marginTop: options.margins.top,
    marginBottom: options.margins.bottom,
    marginLeft: options.margins.left,
    marginRight: options.margins.right,
    ...(Option.isSome(options.pageRanges) ? { pageRanges: options.pageRanges.value } : {}),
    ...(Option.isNone(options.header) && Option.isNone(options.footer) ? {} : {
      displayHeaderFooter: true,
      // An unset one is empty, not Chromium's own (the date, the title, the URL)
      headerTemplate: Option.getOrElse(options.header, () => "<span></span>"),
      footerTemplate: Option.getOrElse(options.footer, () => "<span></span>")
    }),
    preferCSSPageSize: options.preferCssPageSize,
    // Both always sent, so Chromium's embedder never picks them
    generateTaggedPDF: options.tagged,
    generateDocumentOutline: options.outline
  } satisfies Page.PrintToPDFParams
})

/**
 * Sends `Page.printToPDF`, one print of a page at a time, and hands its reply to `claim`, which runs uninterruptibly.
 *
 * Chromium keeps one print of a page: a second `Page.printToPDF` sent before the first is answered leaves the first
 * unanswered. So a print takes the page's permit, and once sent the permit belongs to the command, not to the caller,
 * which can't take the print back: it is released when the command settles (its reply or error, the session's loss,
 * or its timeout). A replaced document doesn't release it, since Chromium still answers that print, and can refuse a
 * second one sent before the answer. A print may outlast `Protocol.CommandTimeout`, so the command waits until the
 * caller's deadline where that is later. A stream handle no caller is left to take is closed.
 */
const printToPdf = <A, R>(
  state: State,
  page: PageEntry,
  params: Page.PrintToPDFParams,
  claim: (result: Page.PrintToPDFResult) => Effect.Effect<A, Adapter.AdapterError, R>
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const on = Protocol.on(page.target.session)
      const deadline = yield* ProtocolClient.CommandDeadline
      const timeout = Duration.toMillis(yield* Protocol.CommandTimeout)
      const lock = page.printLock ??= Semaphore.makeUnsafe(1)
      yield* restore(lock.take(1))
      const atLeast = yield* BrowserClock.after(timeout)
      const until = Option.isSome(deadline) && deadline.value > atLeast ? deadline.value : atLeast
      let reply: Page.PrintToPDFResult | undefined
      let abandoned = false
      const close = ({ stream }: Page.PrintToPDFResult) =>
        stream === undefined ? Effect.void : closeStream(page.target.session, stream)
      const command = Page.printToPDF(params).pipe(
        on,
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(until)),
        Effect.tap((result) => {
          reply = result
          // Apart from the command: the print is over once answered, so closing its stream holds up no other print
          if (abandoned) state.buffer.start(close(result))
          return Effect.void
        })
      )
      const settled = yield* sendHolding(state, command, restore, lock.release(1))
      const result = yield* Kit.protocol(restore(Deferred.await(settled))).pipe(
        Effect.onInterrupt(() =>
          Effect.suspend(() => {
            abandoned = true
            return reply === undefined ? Effect.void : close(reply)
          })
        )
      )
      return yield* claim(result)
    })
  )

const closeStream = (session: ProtocolClient.Session, handle: IO.StreamHandle) =>
  Operation.detached(IO.close({ handle }).pipe(Protocol.on(session), Effect.ignore))

export const pdf = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId, options: Adapter.PdfOptions) {
  const page = yield* pageOf(state, id)
  const params = yield* printing(state, page, options)
  const { data } = yield* printToPdf(state, page, params, Effect.succeed).pipe(reportingGone(state, page, true))
  return yield* Kit.decodeBase64(data, "Page.printToPDF")
})

/** The PDF as Chromium hands it over, a chunk an `IO.read`, its handle closed with the scope. */
export const pdfStream = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: Adapter.PdfOptions) {
    const page = yield* pageOf(state, id)
    const session = page.target.session
    const gone = reportingGone(state, page, true)
    const params = yield* printing(state, page, options)
    // The handle gets its finalizer before the caller can be interrupted again, so it is never left open. `gone`
    // stays outside: a refusal has no handle, and explaining it can wait on a close or removal under way, which the
    // caller's deadline must be able to end
    const handle = yield* printToPdf(
      state,
      page,
      { ...params, transferMode: "ReturnAsStream" },
      ({ stream }) =>
        stream === undefined
          ? Effect.fail(Kit.undecodable("Page.printToPDF", "it returned no stream"))
          : Effect.as(Effect.addFinalizer(() => closeStream(session, stream)), stream)
    ).pipe(gone)
    return Stream.paginate(undefined, () =>
      Kit.protocol(IO.read({ handle }).pipe(Protocol.on(session))).pipe(
        gone,
        Effect.flatMap((chunk) =>
          Effect.map(
            chunk.base64Encoded === true
              ? Kit.decodeBase64(chunk.data, "IO.read")
              : Effect.succeed(new TextEncoder().encode(chunk.data)),
            (bytes) => [bytes.length === 0 ? [] : [bytes], chunk.eof ? Option.none() : Option.some(undefined)] as const
          )
        )
      ))
  }
)

/** The full tree, ignored nodes left out and their children given to their parent. */
export const accessibilityTree = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const page = yield* pageOf(state, id)
  const main = state.frames.get(page.targetId)
  // A child frame's failures are swallowed, so what fails is the page's own session
  const converted = yield* frameTree(state, main?.owner ?? page.target, main?.frameId).pipe(
    reportingGone(state, page, true)
  )
  return converted.length === 1
    ? converted[0]!
    : { role: "RootWebArea", name: "", properties: {}, children: converted }
})

// A frame's tree, read on the session that owns the frame, with each iframe's frame stitched in under it: Chromium
// reads a frame's tree alone
const frameTree = (
  state: State,
  owner: TargetEntry,
  frameId: string | undefined
): Effect.Effect<ReadonlyArray<Adapter.AxNode>, Adapter.AdapterError> =>
  Effect.gen(function*() {
    const on = Protocol.on(owner.session)
    const { nodes } = yield* Kit.protocol(
      Accessibility.getFullAXTree(frameId === undefined ? {} : { frameId: frameId as Page.FrameId }).pipe(on)
    )
    const byId = new Map(nodes.map((node) => [node.nodeId, node]))
    const text = (value: Accessibility.AXValue | undefined) =>
      value === undefined || value.value === undefined ? "" : String(value.value)
    // The frame each iframe holds, by its element, and that frame's tree
    const stitched = new Map<string, ReadonlyArray<Adapter.AxNode>>()
    yield* Effect.forEach(
      nodes.filter((node) => text(node.role) === "Iframe" && node.backendDOMNodeId !== undefined),
      (node) =>
        Effect.gen(function*() {
          const described = yield* DOM.describeNode({ backendNodeId: node.backendDOMNodeId! }).pipe(
            on,
            Effect.option
          )
          const held = Option.flatMap(described, ({ node }) => Option.fromUndefinedOr(node.frameId))
          const child = Option.isSome(held) ? state.frames.get(held.value) : undefined
          if (child === undefined) return
          stitched.set(
            node.nodeId,
            yield* frameTree(state, child.owner, child.frameId).pipe(Effect.orElseSucceed(() => []))
          )
        }),
      { concurrency: "unbounded", discard: true }
    )
    const convert = (node: Accessibility.AXNode): ReadonlyArray<Adapter.AxNode> => {
      const children = [
        ...(node.childIds ?? []).flatMap((child) => {
          const found = byId.get(child)
          return found === undefined ? [] : convert(found)
        }),
        ...(stitched.get(node.nodeId) ?? [])
      ]
      if (node.ignored) return children
      const properties: Record<string, unknown> = {}
      if (node.description !== undefined) properties.description = node.description.value
      if (node.value !== undefined) properties.value = node.value.value
      for (const property of node.properties ?? []) properties[property.name] = property.value.value
      return [{ role: text(node.role), name: text(node.name), properties, children }]
    }
    const root = nodes.find((node) => node.parentId === undefined)
    return root === undefined ? [] : convert(root)
  })

/** A normal target/session end closes input; transport and model failures retain their original errors. */
const normalSourceEnd = (error: Adapter.AdapterError): boolean => {
  const reason = error.reason
  return reason._tag === "Protocol" && reason.error.reason._tag === "SessionEnded" &&
    reason.error.reason.why !== "connectionLost" && reason.error.reason.why !== "modelUnavailable"
}

interface Delivery {
  readonly frame: Adapter.ScreencastFrame
  readonly take: Effect.Effect<void>
}
interface ScreencastOwner {
  readonly frames: Queue.Queue<Delivery, Adapter.AdapterError | Cause.Done>
  readonly pending: Set<() => Effect.Effect<void>>
  status: "reserved" | "pending" | "success" | "failure" | "sessionEnded"
  released: boolean
  stopAtDispatch: number
}
interface ScreencastOwners {
  readonly termination: Deferred.Deferred<void, Adapter.AdapterError>
  time: ReturnType<typeof makeScreencastClock>
  latest: Adapter.ScreencastFrame | undefined
  readonly active: Set<ScreencastOwner>
  /** Starts awaiting an outcome, including abandoned commands retained until reply or session end. */
  readonly pending: Set<ScreencastOwner>
  readonly run: (effect: Effect.Effect<void>) => unknown
  stopping: Deferred.Deferred<void> | undefined
  /** Fresh confirmed or uncertain start evidence not yet covered by a cleanup attempt. */
  needsStop: boolean
  /** A successful start/join with no stop dispatched since, safe for another consumer to reuse. */
  confirmed: boolean
  stops: number
  ended: boolean
}
const screencastOwners = new WeakMap<Protocol.ProtocolSession, Deferred.Deferred<ScreencastOwners>>()

const ownersOf = Effect.fnUntraced(function*(state: State, session: Protocol.ProtocolSession) {
  return yield* Effect.uninterruptible(Effect.suspend(() => {
    const existing = screencastOwners.get(session)
    if (existing !== undefined) return Deferred.await(existing)
    const ready = Deferred.makeUnsafe<ScreencastOwners>()
    screencastOwners.set(session, ready)
    return Effect.gen(function*() {
      const run = yield* FiberSet.makeRuntime().pipe(
        Effect.provideService(Scope.Scope, state.cleanupScope),
        Operation.detached
      )
      const owners: ScreencastOwners = {
        termination: Deferred.makeUnsafe<void, Adapter.AdapterError>(),
        time: makeScreencastClock(),
        latest: undefined,
        active: new Set(),
        pending: new Set(),
        run,
        stopping: undefined,
        needsStop: false,
        confirmed: false,
        stops: 0,
        ended: false
      }
      yield* session.ended.pipe(
        Effect.andThen(Effect.sync(() => {
          owners.ended = true
          owners.active.clear()
          owners.pending.clear()
          owners.needsStop = false
          owners.confirmed = false
        })),
        Operation.detached,
        Effect.forkIn(state.cleanupScope)
      )
      const clock = yield* BrowserClock.CurrentClock
      const frames = yield* session.subscribe(Page.screencastFrame).pipe(
        Effect.provideService(Scope.Scope, state.cleanupScope)
      )
      yield* frames.pipe(
        Stream.mapError(Kit.protocolError),
        Stream.runForEach((event) =>
          Effect.gen(function*() {
            const received = clock.now()
            const jpeg = yield* Kit.decodeBase64(event.data, "Page.screencastFrame")
            const frame = {
              at: owners.time(event.metadata.timestamp, received),
              ...Adapter.jpegSize(jpeg),
              jpeg
            }
            owners.latest = frame
            const pending = new Set(owners.active)
            let acked = false
            const ack = Effect.suspend(() => {
              if (acked || pending.size > 0) return Effect.void
              acked = true
              return Page.screencastFrameAck({ sessionId: event.sessionId }).pipe(
                Protocol.on(session),
                Effect.ignore,
                Effect.provideService(ProtocolClient.CommandDeadline, Option.none())
              )
            })
            for (const owner of pending) {
              const take = () =>
                Effect.suspend(() => {
                  pending.delete(owner)
                  owner.pending.delete(take)
                  return ack
                })
              owner.pending.add(take)
              yield* Queue.offer(owner.frames, { frame, take: take() })
            }
            yield* ack
          })
        ),
        Effect.tapError((error) =>
          Effect.gen(function*() {
            if (normalSourceEnd(error)) {
              yield* Deferred.succeed(owners.termination, undefined)
            } else {
              yield* Deferred.fail(owners.termination, error)
            }
            yield* Effect.forEach([...owners.active], (owner) => Queue.fail(owner.frames, error))
          })
        ),
        Effect.ignore,
        Effect.ensuring(Deferred.succeed(owners.termination, undefined)),
        Operation.detached,
        Effect.forkIn(state.cleanupScope)
      )
      yield* Deferred.succeed(ready, owners)
      return owners
    })
  }))
})

/** Frames as Chromium paints them; the next comes once this one is acknowledged. */
const screencastDeliveries = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const page = yield* pageOf(state, id)
  const session = page.target.session
  const on = Protocol.on(session)
  const owners = yield* ownersOf(state, session)
  const acquiring = yield* Effect.withFiberSucceed((fiber) => fiber)
  let waiting = true
  const stop: Effect.Effect<void> = Effect.suspend(() => {
    if (owners.ended || owners.active.size > 0 || !owners.needsStop || owners.stopping !== undefined) return Effect.void
    const done = Deferred.makeUnsafe<void>()
    owners.stopping = done
    owners.needsStop = false
    owners.confirmed = false
    owners.latest = undefined
    owners.stops++
    // Bound transport writing as well as reply confirmation. A new start waits for this exchange to finish
    // (or be interrupted at its budget) before it can dispatch, so this stop cannot overtake that start.
    return Page.stopScreencast().pipe(
      on,
      Effect.interruptible,
      BrowserClock.timeoutOption(1000),
      Effect.asVoid,
      Effect.ignore,
      Operation.detached,
      Effect.provideService(Protocol.CommandTimeout, Duration.seconds(1)),
      Effect.ensuring(Effect.sync(() => {
        owners.stopping = undefined
        Deferred.doneUnsafe(done, Effect.void)
        // A late start success during the exchange is new evidence of a stream. If no consumer took it,
        // clean that evidence after this stop settles; a failed stop alone never schedules another attempt.
        if (owners.needsStop && owners.active.size === 0 && !owners.ended) owners.run(stop)
      }))
    )
  })
  const owner: ScreencastOwner = {
    frames: yield* Queue.unbounded<Delivery, Adapter.AdapterError | Cause.Done>(),
    pending: new Set(),
    status: "reserved",
    released: false,
    stopAtDispatch: owners.stops
  }
  const release = Effect.suspend(() => {
    if (owner.released) return Effect.void
    owner.released = true
    owners.active.delete(owner)
    if (owner.status === "pending") {
      // Abandonment itself is cleanup evidence; a missing reply must not retain a consumer or add a delay.
      // An exchange already dispatched after this start covers its uncertain outcome. A later success
      // is fresh evidence, reported separately by ReplyOutcome even after this owner has been released.
      if (owner.stopAtDispatch === owners.stops && owners.stopping === undefined) owners.needsStop = true
    }
    return Effect.forEach([...owner.pending], (take) => take()).pipe(
      Effect.andThen(Queue.clear(owner.frames).pipe(Effect.ignore)),
      Effect.andThen(Queue.end(owner.frames)),
      Effect.andThen(stop),
      Effect.asVoid
    )
  })
  const reserve: Effect.Effect<void> = Effect.suspend(() => {
    if (owner.released) return Effect.interrupt
    if (owners.stopping !== undefined) return Deferred.await(owners.stopping).pipe(Effect.andThen(reserve))
    return Effect.void
  })
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      // Ownership is registered before start can be dispatched or its reply consumed. Both the scope and
      // acquisition's failure path release the same idempotent token, so no post-consumption handoff is needed.
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          if (waiting) owners.run(Fiber.interrupt(acquiring))
          return release
        })
      )
      if (!owner.released) {
        owners.active.add(owner)
        if (owners.latest !== undefined && owners.confirmed) {
          yield* Queue.offer(owner.frames, { frame: owners.latest, take: Effect.void })
        }
      }
      yield* restore(
        layoutMetrics(session).pipe(
          Effect.andThen(reserve),
          Effect.andThen(Effect.suspend(() => {
            if (owner.released) return Effect.interrupt
            if (owners.confirmed) {
              owner.status = "success"
              return Effect.void
            }
            const joining = owners.pending.size > 0 || owners.needsStop
            if (!joining) owners.time = makeScreencastClock()
            owner.status = "pending"
            owner.stopAtDispatch = owners.stops
            owners.pending.add(owner)
            return Kit.protocol(
              Page.startScreencast({ format: "jpeg", quality: 90 }).pipe(
                on,
                Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
                  owners.pending.delete(owner)
                  owner.status = outcome
                  if (outcome === "success") {
                    owners.needsStop = true
                    if (owners.stopping === undefined && owner.stopAtDispatch === owners.stops) owners.confirmed = true
                    if (owner.released) owners.run(stop)
                  }
                }),
                Protocol.withLateReplyHandler(() => Effect.void),
                Effect.catch((error) => {
                  const reason = error.reason
                  // Chromium refuses another start while an earlier owned start is already active, even if
                  // that earlier reply is outstanding. Join that stream, without retrying the command.
                  if (
                    joining && reason._tag === "Rejected" && reason.code === -32000 &&
                    reason.description === "Screencast is already active"
                  ) {
                    owner.status = "success"
                    owners.needsStop = true
                    owners.confirmed = true
                    return Effect.void
                  }
                  return Effect.fail(error)
                })
              )
            )
          }))
        )
      ).pipe(Effect.onExit((exit) =>
        Effect.suspend(() => {
          waiting = false
          return Exit.isFailure(exit)
            ? release.pipe(Operation.detached, Effect.forkIn(state.cleanupScope), Effect.asVoid)
            : Effect.void
        })
      ))
    })
  )
  return Stream.fromEffectRepeat(
    Queue.take(owner.frames).pipe(
      Effect.raceFirst(session.ended.pipe(Effect.andThen(Cause.done())))
    )
  )
})

/** A user screencast acknowledges when its stream consumer takes the image. */
export const screencast = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const deliveries = yield* screencastDeliveries(state, id)
  return deliveries.pipe(Stream.mapEffect(({ frame, take }) => Effect.as(take, frame)))
})

/** Anchor each native stream to local receipt time and cap browser-clock deltas at receipt. */
export const makeScreencastClock = () => {
  let origin: { readonly seconds: number; readonly received: number } | undefined
  return (seconds: number | undefined, received: number): Adapter.ScreencastFrame["at"] => {
    if (seconds === undefined) return received as Adapter.ScreencastFrame["at"]
    origin ??= { seconds, received }
    return Math.min(
      received,
      origin.received + Math.round((seconds - origin.seconds) * 1e9)
    ) as Adapter.ScreencastFrame["at"]
  }
}

/** Video is another session consumer; timing and its lifetime are independent of the caller's acquisition deadline. */
export const video = Effect.fnUntraced(
  function*(
    state: State,
    id: L1Target.NavigableId,
    options: Adapter.VideoOptions,
    writer: Option.Option<VideoWriter.VideoWriter>
  ) {
    if (Option.isNone(writer)) {
      return yield* Effect.fail(Kit.unsupported("capability.video", "Chromium video requires a VideoWriter service"))
    }
    const page = yield* pageOf(state, id)
    const directory = Option.orElse(options.directory, () => downloadDirectory(state, page.context.id))
    if (Option.isNone(directory)) {
      return yield* Effect.fail(Kit.unsupported("capability.video", "The context must allow downloads to a directory"))
    }
    // Without a size, the window's layout viewport in CSS pixels, read on the page's session, which a navigation
    // keeps, unlike a realm
    const size = Option.isSome(options.size)
      ? options.size.value
      : yield* layoutMetrics(page.target.session).pipe(
        Effect.map((metrics) =>
          VideoOptions.defaultSize({
            width: metrics.cssLayoutViewport.clientWidth,
            height: metrics.cssLayoutViewport.clientHeight
          })
        )
      )
    return yield* Video.record(
      Effect.gen(function*() {
        const frames = yield* screencastDeliveries(state, id)
        const owners = yield* ownersOf(state, page.target.session)
        return {
          frames: frames.pipe(
            Stream.map(({ frame, take }) => ({
              frame: {
                at: frame.at,
                format: "jpeg" as const,
                data: frame.jpeg,
                width: frame.width,
                height: frame.height
              },
              take
            })),
            Stream.catch((error) => normalSourceEnd(error) ? Stream.empty : Stream.fail(error))
          ),
          ended: Deferred.await(owners.termination),
          // A page that has painted and is static sends no screencast frame until it repaints: its viewport now.
          still: Effect.gen(function*() {
            const clock = yield* BrowserClock.CurrentClock
            const reply = yield* Kit.protocol(
              Page.captureScreenshot({ format: "jpeg", quality: 90, fromSurface: true }).pipe(
                Protocol.on(page.target.session)
              )
            ).pipe(
              // A page that closes during the capture ends the source, as it ends the frames
              Effect.catch((error) => normalSourceEnd(error) ? Effect.succeed(undefined) : Effect.fail(error))
            )
            if (reply === undefined) return undefined
            const { data } = reply
            const jpeg = yield* Kit.decodeBase64(data, "Page.captureScreenshot")
            return { at: clock.now(), format: "jpeg" as const, data: jpeg, ...Adapter.jpegSize(jpeg) }
          })
        }
      }),
      writer.value,
      directory.value,
      { size: Option.some(size), fps: options.fps }
    )
  }
)
