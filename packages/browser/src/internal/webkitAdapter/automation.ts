/**
 * Stock WebKit launched in automation mode: its Automation sessions, a context's browser process each
 * (`webkitAutomation.ts`), make and drive what its inspector only looks at. A page is paired with its Automation
 * handle by a temporary mark on its window; its dialogs are found by asking, since Automation reports none on its own
 * (QUIRKS.md, Q206); and the viewport is the window's size.
 */
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Deadline from "../../Deadline.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import * as Automation from "../../webkit-automation-protocol/Automation.ts"
import * as Runtime from "../../webkit-stock-protocol/Runtime.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as BrowserClock from "../browserClock.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as SetupWait from "../setupWait.ts"
import * as WebKitAutomation from "../webkitAutomation.ts"
import * as FileChooser from "./fileChooser.ts"
import { navigateByScript } from "./navigation.ts"
import { beforeNavigation } from "./network.ts"
import { promptClosed, promptOpened } from "./obligations.ts"
import {
  closeLock,
  closingReason,
  type ContextEntry,
  contextOf,
  frameById,
  initialized,
  livePageOf,
  type PageEntry,
  pageOf,
  placement,
  reportingGone,
  type State
} from "./state.ts"
import { releaseContextRequests, withoutFragment } from "./tree.ts"
import * as Viewport from "./viewport.ts"

// ── Processes and pages ───────────────────────────────────────────────────────────────────────────────────

/** A context's browser process. */
export const processOfContext = (state: State, context: ContextEntry) =>
  Effect.suspend(() => {
    const process = state.automation?.process(context.browserContextId ?? "default")
    return process === undefined
      ? Effect.fail(Kit.gone({ _tag: "UserContext" }, new L1Target.UserContextRemoved({})))
      : Effect.succeed(process)
  })
/** An Automation command, on a process's session. */
export const automationOf = <M extends string, P, A>(
  process: WebKitAutomation.Process,
  command: Protocol.Command<M, P, A>
) => Kit.protocol(command.pipe(Protocol.on(process.automation)))

/** Automation's result of a function, as JSON: one that threw is an empty result, not an error (QUIRKS.md, Q227). */
export const resultOf = (result: string): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(result))
  } catch {
    return Option.none()
  }
}

/**
 * A page's two names: Automation's handle and the inspector's target, paired by a temporary window mark.
 * A handle found now is stored with the page's setup still to run
 * (`fresh`), which the caller runs once it has released the pairing permit.
 */
interface Paired {
  readonly handle: Automation.BrowsingContextHandle
  /** The page's process, where its handle was found now and its setup is still to run. */
  readonly fresh: WebKitAutomation.Process | undefined
}

const pairOnce = Effect.fnUntraced(function*(state: State, page: PageEntry) {
  const known = state.pageHandles.get(page)
  if (known !== undefined) return Option.some<Paired>({ handle: known, fresh: undefined })
  const process = yield* processOfContext(state, page.context)
  const target = page.target
  if (target === undefined || target.ended || page.ended) return Option.none<Paired>()
  const { contexts } = yield* automationOf(process, Automation.getBrowsingContexts())
  const candidates = contexts.filter(({ handle }) => handle !== process.anchor && !state.pairedHandles.has(handle))
  if (candidates.length === 0 || page.ended || target.ended || page.target !== target) return Option.none<Paired>()

  // Concurrent pages can share a time origin. Confirm that both sessions reach the same window.
  const mark = JSON.stringify(`__strider_page_${crypto.randomUUID().replaceAll("-", "")}`)
  const onTarget = (expression: string) =>
    Runtime.evaluate({ expression, returnByValue: true, doNotPauseOnExceptionsAndMuteConsole: true }).pipe(
      Protocol.on(target.session)
    )
  const matched = yield* Effect.gen(function*() {
    const set = yield* onTarget(`Object.defineProperty(window, ${mark}, { value: true, configurable: true }); true`)
      .pipe(Effect.option)
    if (Option.isNone(set) || set.value.wasThrown || set.value.result.value !== true) return Option.none()
    for (const { handle } of candidates) {
      const seen = yield* automationOf(
        process,
        Automation.evaluateJavaScriptFunction({
          browsingContextHandle: handle,
          function: `function() { return Object.hasOwn(window, ${mark}) }`,
          arguments: []
        })
      ).pipe(Effect.map(({ result }) => resultOf(result)), Effect.orElseSucceed(() => Option.none()))
      if (Option.isSome(seen) && seen.value === true) return Option.some(handle)
    }
    return Option.none<Automation.BrowsingContextHandle>()
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        target.ended ? Effect.void : Viewport.cleanup(onTarget(`delete window[${mark}]`)).pipe(Effect.ignore)
      )
    )
  )
  if (Option.isNone(matched) || page.ended || target.ended || page.target !== target) return Option.none<Paired>()

  const handle = matched.value
  state.pageHandles.set(page, handle)
  state.pairedHandles.add(handle)
  page.setup = Deferred.makeUnsafe()
  return Option.some<Paired>({ handle, fresh: process })
})

// Settles the page's setup with how it ended; one interrupted, as when the connection closes, is the page gone
const settleSetup = (page: PageEntry) => <A, E>(exit: Exit.Exit<A, E>) =>
  Effect.sync(() => {
    if (page.setup === undefined) return
    Deferred.doneUnsafe(
      page.setup,
      Exit.isSuccess(exit)
        ? Effect.void
        : Effect.fail(Kit.gone({ _tag: "Page", id: page.id }, page.closing ?? new L1Target.Vanished({})))
    )
  })

/**
 * `effect`, a wait that is no command of its own, ended at the deadline the operation's commands have, if any
 * (`ProtocolClient.CommandDeadline`), and not started once it has passed, failing as a command left unanswered then does, which the bounded adapter makes
 * the operation's `Timeout`.
 */
const beforeDeadline = <A, E, R>(
  what: string,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | Adapter.AdapterError, R> =>
  Effect.gen(function*() {
    const deadline = yield* ProtocolClient.CommandDeadline
    if (Option.isNone(deadline)) return yield* effect
    const left = yield* BrowserClock.left(deadline.value)
    // With no time left, `until` would still start the effect, which could send a command before it ended
    const result = left > 0 ? yield* effect.pipe(BrowserClock.until(deadline.value)) : Option.none()
    if (Option.isSome(result)) return result.value
    return yield* Effect.fail(Kit.protocolError(
      new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method: what, timeout: Duration.millis(left) }) })
    ))
  })

/**
 * Runs `effect` under the browser's focus permit, waiting for it no longer than the operation's deadline: another
 * page's check may hold it for as long as that page's dialog is open.
 */
export const withFocusPermit = <A, E, R>(state: Pick<State, "focusPermit">, effect: Effect.Effect<A, E, R>) =>
  beforeDeadline("WebKit page focus", state.focusPermit.withPermits(1)(effect))

/**
 * Starts a page's setup in the connection's scope. That scope carries no operation's wait, so the page's own
 * (`setupUntil`) is given to the commands the setup sends.
 */
export const startSetup = <A, E>(
  state: Pick<State, "buffer">,
  page: PageEntry,
  setup: Effect.Effect<A, E>
): void => {
  state.buffer.start(setup.pipe(SetupWait.waitingUntil(page.setupUntil ?? Option.none())))
}

/**
 * One look for the page's handle under the pairing permit. The permit covers finding and storing the handle only,
 * not the setup that follows (`afterPairing`), which runs once it's released: closing the page and answering its
 * dialogs wait for the permit, and the setup, which gives the page focus, may be waiting on them. The setup runs in
 * this fiber, or in the connection's scope where `inBackground` says so of the handle, and is settled however it ends.
 */
const pairStep = (
  state: State,
  page: PageEntry,
  inBackground: (handle: Automation.BrowsingContextHandle) => boolean
) =>
  Effect.uninterruptibleMask((restore) =>
    restore(state.pairing.withPermits(1)(pairOnce(state, page))).pipe(
      Effect.flatMap((paired) => {
        if (Option.isNone(paired)) return Effect.succeedNone
        const { fresh, handle } = paired.value
        if (fresh === undefined) return Effect.succeed(Option.some(handle))
        const setup = inBackground(handle)
          ? Effect.sync(() =>
            startSetup(state, page, afterPairing(state, page, handle, fresh).pipe(Effect.onExit(settleSetup(page))))
          )
          : restore(afterPairing(state, page, handle, fresh)).pipe(Effect.onExit(settleSetup(page)))
        return Effect.as(setup, Option.some(handle))
      })
    )
  )

// Automation announces no context, so a page not yet paired is looked for again, on the live clock, until it's found
const pairingInterval = "50 millis"
const pairingSchedule = Schedule.spaced(pairingInterval)
const pairingAttempts = 99

const findPageHandle = Effect.fnUntraced(function*(state: State, page: PageEntry, inBackground: boolean) {
  const found = yield* Effect.suspend(() => page.ended ? Effect.succeedNone : pairStep(state, page, () => inBackground))
    .pipe(
      Effect.repeat({
        schedule: pairingSchedule,
        times: pairingAttempts,
        until: (paired) => Option.isSome(paired) || page.ended
      }),
      BrowserClock.onLive
    )
  if (Option.isSome(found)) return found.value
  return yield* Effect.fail(
    Kit.gone({ _tag: "Page", id: page.id }, page.closing ?? new L1Target.Vanished({}))
  )
})

/** Waits for the setup that follows the page's pairing, failing with the page's end where it was cut short. */
export const pairedSetup = (page: PageEntry) =>
  Effect.suspend(() => page.setup === undefined ? Effect.void : Deferred.await(page.setup))

/** The page's handle, once the page is set up with it: its declared viewport and focus, and a watch for its dialogs. */
export const pageHandleOf = (state: State, page: PageEntry) =>
  findPageHandle(state, page, false).pipe(Effect.tap(() => pairedSetup(page)))

/**
 * The page's handle, without waiting for its setup: for closing the page and answering its dialogs, which the
 * setup, such as giving the page focus, may be waiting on. A handle this finds is set up in the background.
 */
export const knownPageHandleOf = (state: State, page: PageEntry) =>
  Effect.suspend(() => {
    const known = state.pageHandles.get(page)
    return known === undefined ? findPageHandle(state, page, true) : Effect.succeed(known)
  })

const hasFocus = "function() { return document.hasFocus() }"

/** Whether the context's emulated focus covers the page. */
export const focusEmulated = (state: State, page: PageEntry): boolean => {
  const focus = state.registry.overrides(placement(page)).get("FocusEmulation")
  return focus?._tag === "FocusEmulation" && focus.enabled
}

/** Whether a declared viewport covers the page. */
export const viewportEmulated = (state: State, page: PageEntry): boolean =>
  state.registry.overrides(placement(page)).has("Viewport")

const viewportNavigation = (error: Protocol.ProtocolError): boolean =>
  error.reason._tag === "Rejected" &&
  (error.reason.reason === "NoSuchFrame" || error.reason.description === "FrameNotFound")

const focusRefused = Kit.unsupported(
  "emulation.focus",
  "the display's window manager took focus from the browser's other emulated pages: emulated focus needs a display with no window manager, such as Xvfb"
)

/** Gives a page's window the system's focus. */
export const activateWindow = (
  handle: Automation.BrowsingContextHandle,
  process: WebKitAutomation.Process
) => automationOf(process, Automation.switchToBrowsingContext({ browsingContextHandle: handle }))

/**
 * The browser's live pages that emulated focus covers and that have been given focus, in every context, read when
 * called: under the browser's focus permit, these are the pages whose focus a confirmation checks. Every context's
 * windows share one display, so a page given focus can take it from a page of another context. A page not yet given
 * focus, such as one whose context's declaration is still waiting for the permit, has none to have kept.
 */
export const focusedPages = (state: State, except?: PageEntry) =>
  [...state.pages.values()].filter((page) =>
    page !== except && !page.ended && page.focusGiven === true && focusEmulated(state, page)
  )

/**
 * Checks that each page still has focus. A page closed meanwhile is passed over; a page whose focus can't be read
 * fails the check, as one that lost it does, since neither is confirmed. Run under the browser's focus permit, with
 * the pages `focusedPages` reads then, so that no page is given focus between its activation and this check, and a
 * page given focus and then a page not yet given it can't be confused.
 */
export const confirmFocus = Effect.fnUntraced(function*(state: State, pages: Iterable<PageEntry>) {
  for (const page of pages) {
    const handle = state.pageHandles.get(page)
    if (page.ended || handle === undefined) continue
    // A page paired but not yet given focus has none to have kept: its own setup gives it focus later, under the
    // same permit, and checks the others then
    if (page.setup !== undefined && !Deferred.isDoneUnsafe(page.setup) && page.focusGiven !== true) continue
    const process = yield* processOfContext(state, page.context)
    const read = yield* automationOf(
      process,
      Automation.evaluateJavaScriptFunction({ browsingContextHandle: handle, function: hasFocus, arguments: [] })
    ).pipe(Effect.map(({ result }) => resultOf(result)), Effect.result)
    if (page.ended) continue
    if (read._tag === "Failure") return yield* Effect.fail(read.failure)
    if (Option.isNone(read.success) || typeof read.success.value !== "boolean") {
      return yield* Effect.fail(Kit.unsupported(
        "emulation.focus",
        "a page of the context gave no focus state, so its emulated focus couldn't be confirmed"
      ))
    }
    if (!read.success.value) return yield* Effect.fail(focusRefused)
  }
})

/**
 * Gives the page the system's focus, unless it ended or began closing while waiting its turn, then checks that the
 * browser's other emulated pages given focus, in every context, kept theirs. Stock WebKit has no focus emulation, but
 * each page is a window of its own, and on a display with no window manager, such as Xvfb's, a window keeps focus when
 * another is given it, so every page given focus has it. A window manager moves focus instead, across every context's
 * windows, and that's refused rather than left unsaid: the page given focus last is the one refused. The activation
 * and the check run under the browser's focus permit, so no other page's activation, in any context, can fall between
 * them.
 */
export const focusPage = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  handle: Automation.BrowsingContextHandle,
  process: WebKitAutomation.Process
) {
  yield* withFocusPermit(
    state,
    Effect.gen(function*() {
      if (page.ended || page.closing !== undefined) return
      yield* activateWindow(handle, process)
      page.focusGiven = true
      yield* confirmFocus(state, focusedPages(state, page))
    })
  )
})

// Once paired: apply declared focus, watch for dialogs, then size the window
export const afterPairing = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  handle: Automation.BrowsingContextHandle,
  process: WebKitAutomation.Process
) {
  if (focusEmulated(state, page)) {
    yield* focusPage(state, page, handle, process).pipe(
      Effect.catch((error) =>
        Effect.gen(function*() {
          page.focusFailure = error
          yield* Effect.logWarning("A stock WebKit page of an emulated-focus context could not keep focus", error)
        })
      )
    )
  }
  state.buffer.start(watchDialogs(state, page, handle, process))
  const viewport = state.registry.overrides(placement(page)).get("Viewport")
  if (viewport?._tag !== "Viewport") return
  yield* resizeWindow(state, page, viewport).pipe(
    Effect.catch((error) =>
      Effect.gen(function*() {
        page.viewportFailure = Kit.protocolError(error)
        yield* Effect.logWarning("A stock WebKit page default viewport could not be applied", error)
      })
    )
  )
  if (page.popup && !page.ended && page.closing === undefined && page.viewportFailure === undefined) {
    yield* Viewport.confirm(process, handle, viewport).pipe(
      Effect.retry({
        times: 1,
        while: (error) => error.reason._tag === "Protocol" && viewportNavigation(error.reason.error)
      }),
      Effect.catch((error) =>
        Effect.logWarning("A stock WebKit popup's declared viewport could not be confirmed", { page: page.id, error })
      )
    )
  }
})

// A dialog Automation says is open, reported with its message, unless it already is
export const reportDialog = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  handle: Automation.BrowsingContextHandle,
  process: WebKitAutomation.Process
) {
  const message = yield* Automation.messageOfCurrentJavaScriptDialog({ browsingContextHandle: handle }).pipe(
    Protocol.on(process.automation),
    Effect.map((reply) => reply.message),
    Effect.orElseSucceed(() => "")
  )
  yield* state.buffer.run(() => {
    if (page.dialog === undefined && !page.ended) promptOpened(state, page, "unknown", message, "")
  })
})

/**
 * Input that opens a dialog returns once the dialog is decided, as on every backend; Automation's returns as it
 * opens, so the adapter looks for one before the input returns (QUIRKS.md, Q224). The wait for the decision ends as a
 * command's wait for its reply does, at the operation's deadline if there is one, and otherwise, as for a held input's
 * release, after `Protocol.CommandTimeout`: it then fails as a command left unanswered.
 */
export const settleDialog = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  handle: Automation.BrowsingContextHandle,
  process: WebKitAutomation.Process
) {
  const showing = yield* Automation.isShowingJavaScriptDialog({ browsingContextHandle: handle }).pipe(
    Protocol.on(process.automation),
    Effect.map(({ result }) => result),
    Effect.orElseSucceed(() => false)
  )
  if (!showing) return
  if (page.dialog === undefined) yield* reportDialog(state, page, handle, process)
  const deadline = yield* ProtocolClient.CommandDeadline
  const millis = Option.isSome(deadline)
    ? yield* BrowserClock.left(deadline.value)
    : Duration.toMillis(yield* Protocol.CommandTimeout)
  // The dialog's end reaches the model as a fact, which wakes the wait
  const decided = yield* state.buffer.waitFor(() => page.dialog === undefined || page.ended ? true : undefined).pipe(
    BrowserClock.timeoutOption(millis)
  )
  if (Option.isNone(decided)) {
    return yield* Effect.fail(
      new Protocol.ProtocolError({
        reason: new Protocol.NoReply({ method: "WebKit dialog decision", timeout: Duration.millis(millis) })
      })
    )
  }
})

// Stock WebKit's Automation reports a dialog only when asked, and not its kind (QUIRKS.md, Q206)
export const watchDialogs = Effect.fnUntraced(function*(
  state: State,
  page: PageEntry,
  handle: Automation.BrowsingContextHandle,
  process: WebKitAutomation.Process
) {
  const look = Effect.gen(function*() {
    const showing = yield* Automation.isShowingJavaScriptDialog({ browsingContextHandle: handle }).pipe(
      Protocol.on(process.automation),
      Effect.map(({ result }) => result),
      Effect.orElseSucceed(() => false)
    )
    if (showing && page.dialog === undefined) {
      yield* reportDialog(state, page, handle, process)
    } else if (!showing && page.dialog !== undefined) {
      yield* state.buffer.run(() => promptClosed(state, page, "webkit:Automation.isShowingJavaScriptDialog"))
    }
  })
  yield* Effect.suspend(() => page.ended ? Effect.void : look).pipe(
    Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: () => page.ended }),
    BrowserClock.onLive
  )
})

// ── The viewport ──────────────────────────────────────────────────────────────────────────────────────────

const windowRealizationMillis = 5000

/** The viewport, as the window's size less its toolbar's; a page's own window again when it's released. */
export const resizeWindow = (
  state: State,
  page: PageEntry,
  override: Adapter.Override | undefined
): Effect.Effect<void, Protocol.ProtocolError> =>
  Effect.gen(function*() {
    const handle = state.pageHandles.get(page)
    const process = state.automation?.process(page.context.browserContextId ?? "default")
    const closing = () => page.ended || page.closing !== undefined
    if (handle === undefined || process === undefined || closing()) return
    const on = Protocol.on(process.automation)
    if (override?._tag !== "Viewport") {
      const natural = state.naturalWindows.get(page)
      if (natural === undefined) return
      yield* Automation.setWindowFrameOfBrowsingContext({ handle, size: natural }).pipe(on)
      state.naturalWindows.delete(page)
      return
    }
    if (!state.naturalWindows.has(page)) {
      // WebKit GTK can report a popup before its window is realized. Resizing it before this read would lose
      // its original size, so wait for a positive frame before writing anything.
      const read = Automation.getBrowsingContext({ handle }).pipe(on, Effect.map(({ context }) => context.windowSize))
      const realized = yield* Effect.suspend(() => closing() ? Effect.undefined : read).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("50 millis"),
          until: (size) => size === undefined || closing() || (size.width > 0 && size.height > 0)
        }),
        BrowserClock.onLive,
        BrowserClock.timeoutOption(windowRealizationMillis)
      )
      if (closing()) return
      const windowSize = Option.getOrUndefined(realized)
      if (windowSize === undefined) {
        return yield* Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.NoReply({
              method: "Automation.getBrowsingContext (realized window)",
              timeout: Duration.millis(windowRealizationMillis)
            })
          })
        )
      }
      const viewport = yield* Automation.evaluateJavaScriptFunction({
        browsingContextHandle: handle,
        function: "function() { return [innerWidth, innerHeight] }",
        arguments: []
      }).pipe(
        on,
        Effect.map(({ result }) => resultOf(result)),
        Effect.catch((error) =>
          state.chrome.has(process.key) && viewportNavigation(error)
            ? Effect.succeed(Option.none())
            : Effect.fail(error)
        )
      )
      if (closing()) return
      if (!state.naturalWindows.has(page)) {
        // If the WebProcess is switching documents, keep the cached toolbar dimensions.
        state.naturalViewports.delete(page)
        state.naturalWindows.set(page, windowSize)
        if (Option.isSome(viewport) && Array.isArray(viewport.value)) {
          const [width, height] = viewport.value as ReadonlyArray<unknown>
          if (typeof width === "number" && typeof height === "number" && width > 0 && height > 0) {
            state.naturalViewports.set(page, { width, height })
            state.chrome.set(process.key, { width: windowSize.width - width, height: windowSize.height - height })
          }
        }
      }
    }
    const frame = state.chrome.get(process.key) ?? { width: 0, height: 0 }
    yield* Automation.setWindowFrameOfBrowsingContext({
      handle,
      size: { width: override.width + frame.width, height: override.height + frame.height }
    }).pipe(on)
  })

// ── Contexts and pages ────────────────────────────────────────────────────────────────────────────────────

/** The device scale a context's process launched at: 1 where Strider launched none. */
export const scaleOfContext = (state: State, context: ContextEntry): number =>
  state.automation?.process(context.browserContextId ?? "default")?.deviceScaleFactor ?? 1

export const createUserContextLaunched = Effect.fnUntraced(
  function*(state: State, options: Adapter.UserContextOptions) {
    if (options.certificateProxy !== undefined && Option.isSome(options.certificateProxy)) {
      return yield* Effect.fail(Kit.unsupported("clientCertificates", "Stock WebKit takes a proxy only at launch"))
    }
    const refused = Option.isSome(options.proxy) ? WebKitAutomation.refuseProxy(options.proxy.value) : undefined
    if (refused !== undefined) return yield* Effect.fail(Kit.unsupported(refused.capability, refused.hint))
    // Resolved once and refused before a process starts: WebKitGTK takes its scale at launch, in whole numbers
    // only. The process launches at the context's own scale, or else the one a viewport for every context
    // declares, or else 1, and the first two must agree, since nothing changes the scale after
    const id = state.ids.userContext()
    const asked = options.deviceScaleFactor
    const inherited = state.registry.overrides({ context: id }).get("Viewport")
    const inheritedScale = inherited?._tag === "Viewport" ? inherited.deviceScaleFactor : undefined
    const scale = asked ?? inheritedScale ?? 1
    if (!WebKitAutomation.isLaunchScale(scale)) {
      return yield* Effect.fail(Kit.unsupported("emulation.viewport.deviceScaleFactor", WebKitAutomation.wholeScales))
    }
    if (asked !== undefined && inheritedScale !== undefined && asked !== inheritedScale) {
      return yield* Effect.fail(
        Kit.unsupported(
          "emulation.viewport.deviceScaleFactor",
          `${WebKitAutomation.wholeScales}; a viewport for every context is at ${inheritedScale}`
        )
      )
    }
    const process = yield* state.automation!.launch({
      acceptInsecureCerts: options.acceptInsecureCerts,
      proxy: Option.getOrUndefined(options.proxy),
      deviceScaleFactor: scale
    }).pipe(
      Effect.mapError((error) =>
        // A process still starting at the deadline of the operation that starts it is that operation's Timeout
        Deadline.isTimeout(error)
          ? error
          : new Adapter.AdapterError({
            reason: { _tag: "Unsupported", capability: "userContexts", hint: error.message }
          })
      )
    )
    const entry: ContextEntry = {
      ...(options.requestTiming ? { requestTiming: new Map() } : {}),
      ...(options.requestSizes ? { requestSizes: new Map() } : {}),
      id,
      browserContextId: process.key,
      isDefault: false,
      removing: false,
      processEnd: process.contextEnd
    }
    state.contexts.set(entry.id, entry)
    state.contextsByWk.set(process.key, entry)
    yield* FileChooser.watch(state, process)
    yield* state.buffer.run(() =>
      state.buffer.emit({
        _tag: "UserContextAdded",
        context: entry.id,
        isDefault: false,
        created: true,
        ...(options.requestTiming ? { requestTiming: true } : {}),
        ...(options.requestSizes ? { requestSizes: true } : {})
      })
    )
    state.buffer.start(process.closed.pipe(
      Effect.andThen(Effect.suspend(() => {
        const reason = process.contextEnd()
        if (reason === undefined || entry.removing || state.browserEnd !== undefined) return Effect.void
        entry.removing = true
        return finishContext(state, entry, reason).pipe(Effect.andThen(process.close))
      }))
    ))
    return entry.id
  }
)

export const removeUserContextLaunched = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const context = yield* contextOf(state, id)
  if (context.isDefault) {
    return yield* Effect.fail(
      Kit.unsupported("removeDefaultContext", "The default context exists for the whole connection")
    )
  }
  // A removal under way reports the context's end
  if (context.removing) return
  const process = yield* processOfContext(state, context)
  context.removing = true
  yield* process.close
  state.buffer.start(finishContext(state, context))
})

const finishContext = Effect.fnUntraced(function*(
  state: State,
  context: ContextEntry,
  reason?: L1Target.CloseReason
) {
  const inContext = [...state.pages.values()].filter((page) => page.context === context)
  // Its pages' sessions end as the process's connection does. The context ends after they have.
  yield* Effect.forEach(inContext, (page) => page.session.ended, { discard: true })
  releaseContextRequests(state, (request) => request.context === context)
  state.contexts.delete(context.id)
  if (context.browserContextId !== undefined) state.contextsByWk.delete(context.browserContextId)
  yield* state.buffer.run(() => state.buffer.emit({ _tag: "UserContextRemoved", context: context.id, reason }))
})

/**
 * Waits for removal using the handle's page when known. False means unpaired popup labels leave identity
 * ambiguous; the creating operation must report that cleanup could not be confirmed.
 */
export const closeFailedPage = Effect.fnUntraced(function*(
  state: Pick<State, "root" | "pages" | "pageHandles" | "buffer" | "creating">,
  context: ContextEntry,
  process: Pick<WebKitAutomation.Process, "automation">,
  handle: Automation.BrowsingContextHandle,
  before: ReadonlySet<L1Target.NavigableId>
) {
  const paired = () =>
    [...state.pageHandles].find(([page, pairedHandle]) => page.context === context && pairedHandle === handle)?.[0]
  let known = paired()
  // Said before the close is sent, so a setup of the page still waiting its turn doesn't give it focus meanwhile
  if (known !== undefined) known.closing ??= new L1Target.PageClosed({ by: "command" })
  const closed = yield* Automation.closeBrowsingContext({ handle }).pipe(
    Protocol.on(process.automation),
    Kit.protocol,
    Effect.as(true),
    Effect.catch((error) => Viewport.isGone(error) ? Effect.succeed(false) : Effect.fail(error))
  )
  if (!closed) return true
  known ??= paired()
  yield* state.root().drainObserved
  const unpaired = (page: PageEntry) =>
    !page.ended && page.context === context &&
    !before.has(page.id) && !state.pageHandles.has(page)
  yield* state.buffer.waitFor(() => {
    known ??= paired()
    if (known !== undefined) return known.ended || state.pages.get(known.id) !== known ? true : undefined
    const pending = [...state.pages.values()].some((page) => unpaired(page) && !page.popup)
    return !pending && (state.creating.get(context.browserContextId ?? "default") ?? 0) === 0 ? true : undefined
  })
  // Pending-count classification can label the actual created page as a popup. Without a pairing, a
  // surviving popup-labelled candidate is ambiguity, not proof of removal and not a reason to wait on it.
  return known !== undefined || ![...state.pages.values()].some(unpaired)
})

/**
 * `wait`, all a creation does with its window once it has one, ended when the creation is abandoned
 * (`ProtocolClient.CreationAbandoned`), so that the creation's cleanup, which follows, closes its window then: a
 * setup that fails leaves its page unfinished, and a window may not have been announced yet.
 */
const untilAbandoned = <A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E | Adapter.AdapterError, R> =>
  Effect.flatMap(
    ProtocolClient.CreationAbandoned,
    (abandoned): Effect.Effect<A, E | Adapter.AdapterError, R> =>
      Option.isNone(abandoned) ? wait : Effect.raceFirst(
        wait,
        Deferred.await(abandoned.value).pipe(
          Effect.andThen(Effect.fail(Kit.protocolError(
            new Protocol.ProtocolError({
              reason: new Protocol.NoReply({ method: "WebKit page setup", timeout: Duration.zero })
            })
          )))
        )
      )
  )

export const createPageLaunched = (state: State, id: UserContext.Id) =>
  state.setupWait.creating(id)(newPageLaunched(state, id))

const newPageLaunched = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const context = yield* contextOf(state, id)
  const process = yield* processOfContext(state, context)
  const key = context.browserContextId ?? "default"
  const before = new Set(state.pages.keys())
  state.creating.set(key, (state.creating.get(key) ?? 0) + 1)
  const { handle } = yield* automationOf(process, Automation.createBrowsingContext({ presentationHint: "Window" }))
    .pipe(
      Effect.tapError(() => Effect.sync(() => state.creating.set(key, Math.max(0, (state.creating.get(key) ?? 1) - 1))))
    )
  return yield* Effect.gen(function*() {
    // Its first document is still loading, and a navigation sent before it ends is lost (QUIRKS.md, Q211)
    yield* automationOf(
      process,
      Automation.waitForNavigationToComplete({ browsingContextHandle: handle, pageLoadStrategy: "Normal" })
    )
    // A page the browser reports in this context, unpaired or paired to our handle by another creation's search
    const candidate = () => {
      for (const page of state.pages.values()) {
        if (page.context === context && !page.ended && state.pageHandles.get(page) !== undefined) {
          if (state.pageHandles.get(page) === handle) return page
        } else if (page.context === context && !page.ended) return page
      }
      return undefined
    }
    // The end of a page passed over, which was this creation's if Automation no longer lists its window
    let passed: Adapter.AdapterError | undefined
    const round = Effect.gen(function*() {
      yield* state.root().drainObserved
      for (const page of state.pages.values()) {
        if (page.context !== context || page.ended) continue
        if (state.pageHandles.has(page)) {
          if (state.pageHandles.get(page) === handle) return Option.some(page.id)
          continue
        }
        // A page closed while waited on, as by its own creation giving up on it, is passed over
        yield* Deferred.await(page.ready).pipe(
          Effect.catch((error) =>
            page.ended ?
              Effect.sync(() => {
                passed = error
              }) :
              Effect.fail(error)
          )
        )
        if (page.ended) continue
        // A page that isn't this creation's is set up in the background, so this one's deadline never cuts it short
        const paired = yield* pairStep(state, page, (found) => found !== handle)
        if (Option.isSome(paired) && paired.value === handle) return Option.some(page.id)
      }
      // The inspector announces popups too, so which pages are left says nothing of whether this window is one
      const { contexts } = yield* automationOf(process, Automation.getBrowsingContexts())
      if (!contexts.some((listed) => listed.handle === handle)) {
        return yield* Effect.fail(passed ?? Kit.gone({ _tag: "Browser" }, new L1Target.Vanished({})))
      }
      return Option.none<L1Target.NavigableId>()
    })
    // The page arrives as the inspector's event, which wakes the wait; its pairing is then looked for until found.
    const search = Effect.gen(function*() {
      yield* state.buffer.waitFor(candidate)
      // No count of rounds ends this: the window going does, or the creation's deadline or interruption
      while (true) {
        const found = yield* round
        if (Option.isSome(found)) return found.value
        yield* Effect.sleep(pairingInterval)
      }
    })
    const found = yield* search.pipe(BrowserClock.onLive)
    const page = yield* livePageOf(state, found)
    page.openedByStrider = true
    // Paired by another search, its setup may still be running; a refusal of its focus is read once that ends
    yield* beforeDeadline("WebKit page setup", pairedSetup(page).pipe(Effect.andThen(initialized(page))))
    if (page.viewportFailure !== undefined) return yield* Effect.fail(page.viewportFailure)
    const viewport = state.registry.overrides(placement(page)).get("Viewport")
    if (viewport?._tag === "Viewport") yield* Viewport.confirm(process, handle, viewport)
    // Automation opens the window without focus, so element.focus() would fire no focus event. Emulated focus has
    // been given by the setup, and checked
    if (!focusEmulated(state, page)) yield* withFocusPermit(state, activateWindow(handle, process))
    return found
  }).pipe(
    untilAbandoned,
    Effect.onError(() =>
      Viewport.cleanup(closeFailedPage(state, context, process, handle, before)).pipe(
        Effect.flatMap((confirmed) =>
          confirmed ? Effect.void : Effect.die(
            new Error("WebKit failed-page cleanup cannot confirm removal: unpaired popup identity is ambiguous")
          )
        ),
        Effect.catch((error) =>
          Viewport.isGone(error) ? Effect.void : Effect.die(
            new Error("WebKit failed-page cleanup did not confirm removal", { cause: error })
          )
        )
      )
    )
  )
})

const isTargetGone = (error: Adapter.AdapterError): boolean =>
  error.reason._tag === "Protocol" && Kit.isTargetGone(error.reason.error)

const closeGone = (state: State, page: PageEntry, error?: Adapter.AdapterError): Adapter.AdapterError => {
  const protocol = error?.reason._tag === "Protocol" ? error.reason.error : undefined
  return Kit.gone(
    { _tag: "Page", id: page.id },
    state.endedPages?.get(page.id) ??
      Kit.sessionEndReason(state, protocol) ??
      closingReason(state, page) ??
      new L1Target.Vanished({})
  )
}

export const closePageLaunched = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: Adapter.ClosePage) {
    const page = yield* livePageOf(state, id)
    // WebKit answers every beforeunload prompt of an automated page with leave, before any dialog opens
    // (`WebPageProxy::runBeforeUnloadConfirmPanel`), as WebDriver dismisses such prompts implicitly on close and
    // navigation, so no handler can keep the page
    if (options.runBeforeUnload) {
      return yield* Effect.fail(
        Kit.unsupported(
          "close.runBeforeUnload",
          "stock WebKit answers leave for every automated page, so the beforeunload prompt never opens"
        )
      )
    }
    yield* closeLock(page).withPermits(1)(Effect.gen(function*() {
      if (page.closeConfirmed) return
      const live = yield* livePageOf(state, id)
      const handle = yield* knownPageHandleOf(state, live).pipe(
        Effect.mapError((error) => isTargetGone(error) ? closeGone(state, live, error) : error)
      )
      yield* livePageOf(state, id)
      const process = yield* processOfContext(state, live.context)
      const closing = new L1Target.PageClosed({ by: "command", reason: options.reason })
      live.closing = closing
      yield* automationOf(process, Automation.closeBrowsingContext({ handle })).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            if (live.closing === closing) live.closing = undefined
          })
        ),
        Effect.mapError((error) => isTargetGone(error) ? closeGone(state, live, error) : error)
      )
      live.closeConfirmed = true
    }))
  }
)

export const activatePageLaunched = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const page = yield* pageOf(state, id)
  const handle = yield* pageHandleOf(state, page)
  const process = yield* processOfContext(state, page.context)
  yield* activateWindow(handle, process).pipe(reportingGone(state, page))
})

/** A navigation the browser starts: Automation's, for a page; a child frame's by script. */
export const navigateLaunched = Effect.fnUntraced(function*(
  state: State,
  navigable: L1Target.NavigableId,
  url: string,
  options: Adapter.NavigateOptions
) {
  const frame = yield* frameById(state, navigable)
  yield* initialized(frame.page)
  if (frame.parent !== undefined) return yield* navigateByScript(state, navigable, url, options)
  if (Option.isSome(options.referrer)) {
    return yield* Effect.fail(
      Kit.unsupported("navigation.referrer", "stock WebKit's Automation navigates with no referrer of the caller's")
    )
  }
  if (Option.isSome(options.referrerPolicy)) {
    return yield* Effect.fail(
      Kit.unsupported("navigation.referrerPolicy", "stock WebKit's Automation navigates with no policy of the caller's")
    )
  }
  yield* Deferred.await(frame.page.ready)
  const retention = beforeNavigation(state, frame.page)
  if (retention !== undefined) yield* retention
  const document = frame.document
  if (document !== undefined && url.includes("#") && withoutFragment(url) === withoutFragment(document.url)) {
    return yield* Effect.fail(
      Kit.unsupported("navigation.sameDocument", "stock WebKit's inspector reports no same-document navigation")
    )
  }
  const handle = yield* pageHandleOf(state, frame.page)
  const process = yield* processOfContext(state, frame.page.context)
  const id = Kit.expect(state.ids, frame.expected, url)
  yield* automationOf(process, Automation.navigateBrowsingContext({ handle, url, pageLoadStrategy: "None" })).pipe(
    Effect.tapError(() => Effect.sync(() => Kit.unexpect(frame.expected, id)))
  )
  return id
})
