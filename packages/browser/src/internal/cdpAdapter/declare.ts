/**
 * Declarations on CDP: what the registry (`declarations.ts`) says each target gets, applied in its gate before
 * its scripts run and again to every target in scope when a registration comes or goes. A context that is about
 * to be removed skips the release of its own file chooser, challenge, credential, download and override
 * declarations; if the removal is refused, `restoreContext` reconciles its targets with the declarations that remain.
 */
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as BrowserCdp from "../../cdp/Browser.ts"
import * as Emulation from "../../cdp/Emulation.ts"
import * as Fetch from "../../cdp/Fetch.ts"
import * as Network from "../../cdp/Network.ts"
import * as Page from "../../cdp/Page.ts"
import * as Runtime from "../../cdp/Runtime.ts"
import * as Target from "../../cdp/Target.ts"
import type * as Deadline from "../../Deadline.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Cleanup from "../declarationCleanup.ts"
import * as Declarations from "../declarations.ts"
import * as Operation from "../operation.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as SetupWait from "../setupWait.ts"
import * as TimeZone from "../timeZone.ts"
import * as WorldNames from "../worldNames.ts"
import * as HostBridge from "./hostBridge.ts"
import * as InFlight from "./inFlight.ts"
import { dialogOpen, navigationPending, releaseOn } from "./release.ts"
import {
  autoAttachLock,
  type ContextEntry,
  contextLock,
  contextOf,
  credentialsScope,
  downloadDirectory,
  forgetRetiredFrames,
  type PageEntry,
  pageless,
  pageNow,
  placement,
  placementOf,
  rendererGone,
  reportingGone,
  type State,
  streamOwner,
  type TargetEntry
} from "./state.ts"
import { installHostBridgeGates } from "./targets.ts"

/** Initial commands are written before resume; their replies and state updates finish in the gate's scope. */
export interface Setup {
  readonly send: <M extends string, P, A>(
    command: Protocol.Command<M, P, A>,
    receive?: (result: A) => void
  ) => Effect.Effect<void, Protocol.ProtocolError>
  /** Writes a reading whose failed reply leaves it unread, given `undefined`, rather than failing the setup. */
  readonly read: <M extends string, P, A>(
    command: Protocol.Command<M, P, A>,
    receive: (result: A | undefined) => void
  ) => Effect.Effect<void, Protocol.ProtocolError>
}

type Send = <M extends string, P, A>(command: Protocol.Command<M, P, A>) => Effect.Effect<void, Protocol.ProtocolError>

const crashedIframe = (target: TargetEntry) => target.kind === "iframe" && !target.ended && rendererGone(target)

const crashedError = new Protocol.ProtocolError({
  reason: new Protocol.SessionEnded({ why: "crashed" })
})

const liveRenderer = (target: TargetEntry): Send => (command) =>
  Effect.suspend(() =>
    crashedIframe(target)
      ? Effect.fail(crashedError)
      : command.pipe(Protocol.on(target.session), Effect.asVoid)
  )

/**
 * Chromium lets one session per renderer process hold the locale and the time zone, and refuses any other's. The
 * renderer then already emulates one, so the refusal fails nothing.
 */
export const heldElsewhere = (error: Protocol.ProtocolError): boolean => {
  if (error.reason._tag !== "Rejected") return false
  const { description, method } = error.reason
  return (method === "Emulation.setLocaleOverride" &&
    description.includes("Another locale override is already in effect")) ||
    (method === "Emulation.setTimezoneOverride" && description.includes("Timezone override is already in effect"))
}

const unlessHeld = <R>(effect: Effect.Effect<void, Protocol.ProtocolError, R>) =>
  effect.pipe(Effect.catchIf(heldElsewhere, () => Effect.void))

/** A URL pattern no request matches: a scheme nothing uses, which keeps a worker's interceptor installed. */
const nothing = "strider-intercepts-nothing:"

// Requests fail offline, and `navigator.onLine` says so. Throttling is the same command, so the two are applied
// together. The two commands, one each, so a worker's gate can write both before its resume
const networkCommands = (
  session: ProtocolClient.Session,
  offline: boolean,
  conditions: Extract<Adapter.Override, { _tag: "NetworkConditions" }> | undefined,
  on: Send = (command) => command.pipe(Protocol.on(session), Effect.asVoid)
): ReadonlyArray<Effect.Effect<void, Protocol.ProtocolError>> => {
  const state = {
    offline,
    latency: conditions?.latency ?? 0,
    downloadThroughput: conditions?.download ?? -1,
    uploadThroughput: conditions?.upload ?? -1
  }
  return [
    Network.emulateNetworkConditionsByRule({ matchedNetworkConditions: [{ urlPattern: "", ...state }] }).pipe(
      on
    ),
    Network.overrideNetworkState(state).pipe(on)
  ]
}

const network = (...args: Parameters<typeof networkCommands>) => Effect.all(networkCommands(...args), { discard: true })

const dimensions = Effect.fnUntraced(function*(state: State, target: TargetEntry) {
  const on = Protocol.on(target.session)
  const { executionContextId } = yield* Page.createIsolatedWorld({
    frameId: (target.frame?.frameId ?? target.targetId) as Page.FrameId,
    worldName: WorldNames.wire(state.worlds, "__strider_viewport")
  }).pipe(on)
  if (!Number.isFinite(executionContextId)) {
    return yield* Effect.fail(
      new Protocol.ProtocolError({
        reason: new Protocol.Decode({
          method: "Page.createIsolatedWorld",
          issue: "Expected a viewport measurement context"
        })
      })
    )
  }
  const { result } = yield* Runtime.evaluate({
    expression: "[innerWidth, innerHeight]",
    contextId: executionContextId,
    returnByValue: true
  }).pipe(on)
  const value = result.value
  if (
    !Array.isArray(value) || typeof value[0] !== "number" || typeof value[1] !== "number" ||
    !Number.isFinite(value[0]) || !Number.isFinite(value[1]) || value[0] <= 0 || value[1] <= 0
  ) {
    return yield* Effect.fail(
      new Protocol.ProtocolError({
        reason: new Protocol.Decode({ method: "Runtime.evaluate", issue: "Expected viewport dimensions" })
      })
    )
  }
  return { width: value[0], height: value[1] }
})

/**
 * The size a viewport override gives a page: the override's, or for a popup whose window confirmed the size its
 * opener asked for, that size, which its context's viewport doesn't change. A viewport declared on the popup itself
 * sizes it.
 */
const overrideSize = (state: State, target: TargetEntry, override: Adapter.Override & { readonly _tag: "Viewport" }) =>
  target.windowSize !== undefined && target.page !== undefined &&
    override === state.registry.overrides({ context: target.page.context.id }).get("Viewport")
    ? target.windowSize
    : { width: override.width, height: override.height }

// The screen takes the viewport's size, and a mobile viewport's orientation follows its shape: without them, Chromium
// keeps the real window's screen, so `screen`, `screen.orientation` and `window.orientation` ignore the viewport and
// no `orientationchange` fires when it turns. Clearing the override restores the screen with the rest.
const deviceMetrics = (
  override: Extract<Adapter.Override, { readonly _tag: "Viewport" }>,
  size: { readonly width: number; readonly height: number } = override
) => ({
  width: size.width,
  height: size.height,
  deviceScaleFactor: override.deviceScaleFactor,
  mobile: override.mobile,
  screenWidth: size.width,
  screenHeight: size.height,
  ...(override.mobile
    ? {
      screenOrientation: size.width > size.height
        ? { type: "landscapePrimary" as const, angle: 90 }
        : { type: "portraitPrimary" as const, angle: 0 }
    }
    : {})
})

const applyViewport = (
  state: State,
  target: TargetEntry,
  effective: ReadonlyMap<Adapter.Override["_tag"], Adapter.Override>
) =>
  Effect.suspend(() => {
    const override = (target.page === undefined ? effective : state.registry.overrides(placement(target.page))).get(
      "Viewport"
    )
    if (override?._tag === "Viewport") {
      return Effect.gen(function*() {
        if (target.viewport === undefined) {
          target.viewport = yield* dimensions(state, target).pipe(
            Effect.match({ onFailure: () => null, onSuccess: (value) => value })
          )
        }
        yield* Emulation.setDeviceMetricsOverride(
          deviceMetrics(override, overrideSize(state, target, override))
        ).pipe(Protocol.on(target.session))
      })
    }
    return Effect.gen(function*() {
      // Subscribe before clearing: a resize can precede the command's reply.
      const resized = yield* target.session.subscribe(Page.frameResized)
      const operation = yield* Operation.current
      if (Option.isSome(operation)) operation.value.markSent()
      yield* Emulation.clearDeviceMetricsOverride().pipe(Protocol.on(target.session))
      if (Option.isSome(operation)) operation.value.markConfirmed()
      const original = target.viewport
      if (original === undefined || original === null) {
        return yield* Effect.logWarning(
          "CDP viewport restoration could not be verified: original dimensions are unknown"
        ).pipe(
          Effect.annotateLogs("browser.page.id", target.page?.id)
        )
      }
      yield* Stream.concat(Stream.succeed(undefined), resized).pipe(
        Stream.mapEffect(() =>
          dimensions(state, target).pipe(Effect.tap((value) =>
            Effect.sync(() => {
              if (Option.isSome(operation)) operation.value.observeValue(value)
            })
          ))
        ),
        Stream.filter((value) => value.width === original.width && value.height === original.height),
        Stream.take(1),
        Stream.runDrain
      )
      target.viewport = undefined
    }).pipe(Effect.scoped)
  })

const viewport = (
  state: State,
  target: TargetEntry,
  effective: ReadonlyMap<Adapter.Override["_tag"], Adapter.Override>
) => {
  // Chromium refuses the device-metrics commands on any target that isn't top-level: an out-of-process iframe takes
  // its size from its frame in the parent page.
  // Measuring needs a running renderer too, and an iframe waiting for the debugger has none until its setup ends.
  if (target.kind !== "page") return Effect.void
  const lock = target.viewportLock ??= Semaphore.makeUnsafe(1)
  return lock.withPermits(1)(applyViewport(state, target, effective))
}

/** A time zone as written, which the declaration checked, in the form Chromium takes. */
const zoneForCdp = (timeZone: string) => {
  const zone = TimeZone.parse(timeZone)
  return zone === undefined ? timeZone : TimeZone.cdp(zone)
}

/**
 * A user-agent override's string, platform, and client hints, as both domains take them. Without
 * `userAgentMetadata`, Chromium sends no client hints for an override; with it and no brands, it keeps its own
 * brands. With no override in force the string is empty, which Chromium takes as none, so its own user agent and
 * client hints come back while `acceptLanguage` still applies: sending its default string would be an override
 * without client hints.
 */
const userAgentFields = (userAgent: Adapter.Override | undefined) =>
  userAgent?._tag !== "UserAgent" ? { userAgent: "" } : {
    userAgent: userAgent.userAgent,
    ...(Option.isSome(userAgent.platform) ? { platform: userAgent.platform.value } : {}),
    ...(Option.isSome(userAgent.clientHints) ? { userAgentMetadata: userAgent.clientHints.value } : {})
  }

/**
 * Whether an out-of-process frame runs in its page's main-frame renderer, as a frame of the page's own site inside a
 * cross-site frame does. Only a frame that another frame's session attached can. Chromium answers both queries in
 * the order sent where one renderer runs both targets, so a main frame's answer that isn't in by the frame's comes
 * from another renderer, and a main frame that's busy or shows a dialog holds nothing up.
 */
export const sharesMainRenderer = (target: TargetEntry): Effect.Effect<boolean, Protocol.ProtocolError> =>
  Effect.suspend(() => {
    const main = target.page?.target
    if (target.kind !== "iframe" || main === undefined || target.attachedBy?.kind === "page") {
      return Effect.succeed(false)
    }
    return Effect.gen(function*() {
      const scope = yield* Effect.scope
      let answered = false
      const mainReply = yield* main.session.start(Runtime.getIsolateId(), scope).pipe(
        Effect.provideService(ProtocolClient.ReplyReceived, () => {
          answered = true
        }),
        Effect.option
      )
      const own = yield* target.session.sendSequenced(Runtime.getIsolateId())
      if (!answered || Option.isNone(mainReply)) return false
      const reply = yield* Effect.option(mainReply.value)
      return Option.isSome(reply) && reply.value.result.id === own.result.id
    }).pipe(Effect.scoped)
  })

/**
 * Turns focus emulation on or off for a target. Chromium keeps one switch per page in each renderer, which every
 * session attached there writes, and turns it off as any session that turned it on closes. So a frame in the
 * main-frame renderer is left to the page's session: closing its own, which Chromium does after destroying the
 * frame's document, can crash the renderer (fixed in Chromium by commit fa7ae2505fff).
 */
const emulateFocus = (target: TargetEntry, enabled: boolean, on: Send) =>
  Effect.suspend(() => {
    // It dispatches focus events in the document, which evicts a page from the back/forward cache, so it waits for
    // the restore (`applyMissedFocus`)
    if (target.cached === true) {
      ;(target.missedOverrides ??= new Set()).add("FocusEmulation")
      return Effect.void
    }
    return Effect.flatMap(sharesMainRenderer(target), (shared) => {
      if (shared) return Effect.void
      const switchedOn = target.switchedOn ??= new Set()
      if (enabled) switchedOn.add("FocusEmulation")
      else switchedOn.delete("FocusEmulation")
      return Emulation.setFocusEmulationEnabled({ enabled }).pipe(on)
    })
  })

/** Sends a restored iframe the focus emulation its session was asked for while its document was cached. */
export const applyMissedFocus = (state: State, target: TargetEntry): Effect.Effect<void> =>
  withOverrides(
    target,
    Effect.suspend(() =>
      target.missedOverrides?.delete("FocusEmulation") === true
        ? applyOverride(state, target, "FocusEmulation", state.registry.overrides(placement(target.page!)))
        : Effect.void
    )
  ).pipe(Effect.ignore)

type Kind = Adapter.Override["_tag"]

/** The settings Chromium keeps for a page's part in one renderer, which every session attached there writes. */
const pageKinds: ReadonlyArray<Kind> = ["JavaScriptEnabled", "Touch", "Media", "FocusEmulation"]

/** The settings Chromium keeps for a whole renderer process, whichever pages it holds. */
const processKinds: ReadonlyArray<Kind> = ["Locale", "TimeZone", "CpuThrottling", "Offline", "NetworkConditions"]

/** The settings Chromium resets as any session closes, even one that never set them. */
const anySessionKinds: ReadonlyArray<Kind> = ["Media", "Offline", "NetworkConditions"]

/**
 * Whether restoring a target's settings can depend on knowing its renderer. Focus emulation alone doesn't ask: with
 * the renderer unknown it is sent to every frame that had it.
 */
const tracksRenderer = (kind: Kind) =>
  kind !== "FocusEmulation" && (pageKinds.includes(kind) || processKinds.includes(kind))

/** Network emulation is one pair of commands, whichever of its two kinds asks for it. */
const restorable = (kinds: ReadonlyArray<Kind>) =>
  kinds.includes("Offline") ? kinds.filter((kind) => kind !== "NetworkConditions") : kinds

const restoreTargets = (state: State, page: PageEntry) =>
  [...state.targets.values()].filter((target) =>
    (target.kind === "page" || target.kind === "iframe") && !target.ended &&
    !rendererGone(target) && target.page !== undefined && target.page.context === page.context &&
    !target.page.ended && target.page.closing === undefined
  )

/**
 * Disables a target's scripts again, where they're declared off and it runs in the reset `renderer`, if that's known.
 * Chromium handles this command ahead of the renderer's main thread, and resets on that thread, so a command the main
 * thread answers is sent first: a toggle sent at once could land before the reset. No lock is held while waiting, as
 * the page may be busy or showing a dialog. A frame that changed site during the wait for the lock is asked again, as
 * the answer may name a renderer it has left.
 */
const disableScriptsAgain = (
  state: State,
  target: TargetEntry,
  renderer: string | undefined
): Effect.Effect<void> => {
  const disabled = () => {
    const override = state.registry.overrides(placement(target.page!)).get("JavaScriptEnabled")
    return override?._tag === "JavaScriptEnabled" && !override.enabled
  }
  return Effect.suspend(() => {
    if (!disabled()) return Effect.void
    const moves = target.moves
    return Runtime.getIsolateId().pipe(
      Protocol.on(target.session),
      Effect.flatMap(({ id }) =>
        renderer !== undefined && id !== renderer ? Effect.void : withOverrides(
          target,
          Effect.suspend(() => {
            if (!disabled()) return Effect.succeed(false)
            if (target.moves !== moves) return Effect.succeed(true)
            // Chromium ignores a session disabling scripts that has them disabled, so it is told they're on first.
            // Both are written before either reply.
            const on = liveRenderer(target)
            return Effect.all([
              on(Emulation.setScriptExecutionDisabled({ value: false })),
              on(Emulation.setScriptExecutionDisabled({ value: true }))
            ], { concurrency: "unbounded", discard: true }).pipe(Effect.as(false))
          })
        ).pipe(Effect.flatMap((moved) => moved ? disableScriptsAgain(state, target, renderer) : Effect.void))
      )
    )
  }).pipe(Effect.ignore)
}

/** Sends a target the settings in force for its page, of the kinds given, after a reset of `renderer`. */
const sendAgain = (state: State, target: TargetEntry, kinds: ReadonlyArray<Kind>, renderer?: string) => {
  const others = withOverrides(
    target,
    Effect.suspend(() => {
      const overrides = state.registry.overrides(placement(target.page!))
      return Effect.forEach(
        restorable(
          kinds.filter((kind) => kind !== "JavaScriptEnabled" && (overrides.has(kind) || kind === "FocusEmulation"))
        ),
        (kind) =>
          kind === "FocusEmulation" && !target.switchedOn?.has(kind)
            ? Effect.void
            : applyOverride(state, target, kind, overrides),
        { discard: true }
      )
    })
  ).pipe(Effect.ignore)
  return kinds.includes("JavaScriptEnabled")
    ? Effect.all([others, disableScriptsAgain(state, target, renderer)], { concurrency: "unbounded", discard: true })
    : others
}

/**
 * Chromium resets what a closing session had set for everything that shares its renderer, so the settings in force
 * are sent again there: what a page keeps for its part of the renderer to one target of the page, and what the
 * process keeps to one target in it. A target whose renderer isn't known counts as sharing it. Where `ended` was
 * asked for its renderer and hasn't answered, scripts are disabled again in the page's other frames, though that lets
 * them run for a moment where nothing was reset. One never asked held none of these settings.
 *
 * `ended` is the target whose session closed, or left the renderer. `kinds` narrows what was reset, and `except` is a
 * target that needs nothing, having moved.
 */
export const restoreSettings = (
  state: State,
  ended: TargetEntry,
  kinds: ReadonlyArray<Kind> = [...pageKinds, ...processKinds],
  except?: TargetEntry
) => {
  const page = ended.page
  if (page === undefined || (ended.kind !== "page" && ended.kind !== "iframe")) return Effect.void
  // Read now, before the caller changes what the session has switched on or where it is
  const renderer = ended.renderer
  const reset = ended.rendererAsked === true
    ? kinds
    : kinds.filter((kind) => kind === "FocusEmulation" || anySessionKinds.includes(kind))
  const focused = ended.switchedOn?.has("FocusEmulation") === true
  // Attached by the page's own session, a frame is in another renderer than the main frame
  const apart = ended.kind === "iframe" && ended.attachedBy?.kind === "page"
  return Effect.suspend(() => {
    const plan = new Map<TargetEntry, Array<Kind>>()
    const live = restoreTargets(state, page).filter((target) => target !== except)
      // The page's session first: a frame in the main frame's renderer leaves focus emulation to it
      .sort((a, b) => Number(b.kind === "page") - Number(a.kind === "page"))
    for (const kind of reset) {
      if (kind === "FocusEmulation" && !focused) continue
      const perPage = pageKinds.includes(kind)
      const candidates = live.filter((target) => {
        if (perPage && target.page !== page) return false
        // With the reset renderer unknown, the main frame's isn't it for a frame attached apart from it
        if (kind === "JavaScriptEnabled" && renderer === undefined && apart && target === page.target) return false
        if (kind === "FocusEmulation") {
          if (!target.switchedOn?.has(kind)) return false
          if (renderer === undefined || target.renderer === undefined) return !(apart && target === page.target)
        } else if (!state.registry.overrides(placement(target.page!)).has(kind)) return false
        return renderer === undefined || target.renderer === undefined || target.renderer === renderer
      })
      const known = renderer === undefined ? undefined : candidates.find((target) => target.renderer === renderer)
      for (const target of candidates) {
        if (renderer !== undefined && target.renderer === renderer && target !== known) continue
        const planned = plan.get(target)
        if (planned === undefined) plan.set(target, [kind])
        else planned.push(kind)
      }
    }
    return Effect.forEach(plan, ([target, lost]) => sendAgain(state, target, lost, renderer), {
      concurrency: "unbounded",
      discard: true
    })
  })
}

/**
 * A page that releases or changes a setting its renderer process holds takes it from the other pages there, so each
 * of them is sent its own again.
 */
const restoreOtherPages = (state: State, declaration: Adapter.Declaration, scope: Adapter.DeclarationScope) =>
  Effect.suspend(() => {
    if (declaration._tag !== "Override" || !processKinds.includes(declaration.override._tag)) return Effect.void
    const kind = declaration.override._tag
    // The two network kinds are one state
    const same: ReadonlyArray<Kind> = kind === "Offline" || kind === "NetworkConditions"
      ? ["Offline", "NetworkConditions"]
      : [kind]
    const sends = new Set<TargetEntry>()
    for (const changed of targetsInScope(state, scope)) {
      if (changed.renderer === undefined || changed.page === undefined) continue
      const other = restoreTargets(state, changed.page).find((target) =>
        target.page !== changed.page && target.renderer === changed.renderer &&
        same.some((kind) => state.registry.overrides(placement(target.page!)).has(kind))
      )
      if (other !== undefined) sends.add(other)
    }
    for (const target of sends) state.buffer.start(sendAgain(state, target, same))
    return Effect.void
  })

/** Reads which renderer a target runs in. */
const readRenderer = (target: TargetEntry) =>
  Effect.suspend(() =>
    crashedIframe(target)
      ? Effect.fail(crashedError)
      : Effect.suspend(() => {
        target.rendererAsked = true
        return Runtime.getIsolateId().pipe(
          Protocol.on(target.session),
          Effect.map(({ id }) => {
            target.renderer = id
          })
        )
      })
  )

/**
 * A page's or out-of-process frame's session committed a document that may run in another renderer, the session
 * staying. Chromium switches off what the session had set in the renderer it left, and restores what it held in the
 * one it entered. A frame that moved into the main-frame renderer switches focus emulation off there, before closing
 * its session can, and then the page's session and the page's other frames send it again. One that moved out of that
 * renderer, never sent it, gets it now. A locale or time zone the session was refused is sent where it arrived.
 */
export const frameMoved = (state: State, target: TargetEntry) => {
  const page = target.page
  if (page === undefined) return Effect.void
  const left = target.renderer
  const asked = target.rendererAsked === true
  // A page's session leaving a renderer resets it for the frames there; a frame's is followed by the steps below
  const resend = target.kind === "iframe"
    ? restoreSettings(state, target, ["FocusEmulation"], target)
    : Effect.void
  const follow = target.kind !== "iframe" ? Effect.void : withOverrides(
    target,
    Effect.suspend(() => {
      const overrides = state.registry.overrides(placement(page))
      if (target.ended || !kindsFor(state, page, overrides).includes("FocusEmulation")) return Effect.void
      if (!target.switchedOn?.has("FocusEmulation")) {
        return applyOverride(state, target, "FocusEmulation", overrides)
      }
      return Effect.flatMap(sharesMainRenderer(target), (shared) =>
        shared
          // Still recorded as on until Chromium has answered: a session that ends first turns the switch off
          ? liveRenderer(target)(Emulation.setFocusEmulationEnabled({ enabled: false })).pipe(
            Effect.tap(() => Effect.sync(() => target.switchedOn?.delete("FocusEmulation")))
          )
          : Effect.void)
    })
  ).pipe(Effect.ignore)
  const focus = Effect.andThen(follow, resend)
  if (!asked) return focus
  // What was reset is read from the target as it was, so this is planned before the new renderer is known
  const reset = restoreSettings(
    state,
    { ...target, renderer: left },
    [...pageKinds, ...processKinds].filter((kind) => target.kind === "page" || kind !== "FocusEmulation"),
    target
  )
  // Unknown until answered
  target.renderer = undefined
  return Effect.andThen(
    readRenderer(target).pipe(Effect.ignore),
    Effect.suspend(() =>
      // At once: the reset waits on the frames left behind, which may be busy or show a dialog
      left !== undefined && target.renderer === left ? focus : Effect.all(
        [focus, reset, sendAgain(state, target, ["Locale", "TimeZone"])],
        { concurrency: "unbounded", discard: true }
      )
    )
  )
}

const sendOverride = (
  state: State,
  target: TargetEntry,
  kind: Adapter.Override["_tag"],
  effective: ReadonlyMap<Adapter.Override["_tag"], Adapter.Override>,
  on: Send = liveRenderer(target)
): Effect.Effect<void, Protocol.ProtocolError> => {
  const session = target.session
  const override = effective.get(kind)
  // Chromium keeps the position for the whole tab, so the page's session alone holds it: an iframe's end would
  // otherwise clear it
  if (kind === "Geolocation" && target.kind !== "page") return Effect.void
  if (kind === "Offline" || kind === "NetworkConditions") {
    const offline = effective.get("Offline")
    const conditions = effective.get("NetworkConditions")
    return network(
      session,
      offline?._tag === "Offline" && offline.offline,
      conditions?._tag === "NetworkConditions" ? conditions : undefined,
      on
    )
  }
  if (kind === "UserAgent" || kind === "Locale") {
    const userAgent = effective.get("UserAgent")
    const locale = effective.get("Locale")
    const combined = Emulation.setUserAgentOverride({
      ...userAgentFields(userAgent),
      ...(locale?._tag === "Locale" ? { acceptLanguage: locale.locale } : {})
    }).pipe(on)
    if (kind === "UserAgent") return combined
    const language = Emulation.setLocaleOverride(locale?._tag === "Locale" ? { locale: locale.locale } : {}).pipe(
      on,
      unlessHeld
    )
    return locale === undefined
      ? combined.pipe(Effect.andThen(language))
      : language.pipe(Effect.andThen(combined))
  }
  if (override === undefined) {
    switch (kind) {
      case "Viewport":
        return viewport(state, target, effective)
      case "TimeZone":
        return Emulation.setTimezoneOverride({ timezoneId: "" }).pipe(on, unlessHeld)
      case "Geolocation":
        return Emulation.clearGeolocationOverride().pipe(on)
      case "Media":
        return Emulation.setEmulatedMedia({ media: "", features: [] }).pipe(on)
      case "CpuThrottling":
        return Emulation.setCPUThrottlingRate({ rate: 1 }).pipe(on)
      case "ExtraHeaders":
        return Network.setExtraHTTPHeaders({ headers: {} }).pipe(on)
      case "JavaScriptEnabled":
        return Emulation.setScriptExecutionDisabled({ value: false }).pipe(on)
      case "BypassCsp":
        return Page.setBypassCSP({ enabled: false }).pipe(on)
      case "Touch":
        return Emulation.setTouchEmulationEnabled({ enabled: false }).pipe(on)
      case "FocusEmulation":
        // A tab in a context that emulates focus for its life renders only with it
        return emulateFocus(target, target.page?.context.focusEmulated === true, on)
      case "CacheDisabled":
        return sendCache(target, cacheDisabled(state, target, effective), on)
      case "ServiceWorkersBypassed":
        return Network.setBypassServiceWorker({ bypass: false }).pipe(on)
    }
  }
  switch (override._tag) {
    case "Viewport":
      return viewport(state, target, effective)
    case "UserAgent":
    case "Locale":
      // Applied together, above
      return Effect.void
    case "TimeZone":
      return Emulation.setTimezoneOverride({ timezoneId: zoneForCdp(override.timeZone) }).pipe(on, unlessHeld)
    case "Geolocation":
      return Option.match(override.position, {
        onNone: () => Emulation.setGeolocationOverride({}).pipe(on),
        onSome: (position) => Emulation.setGeolocationOverride(position).pipe(on)
      })
    case "Media":
      return Emulation.setEmulatedMedia({
        media: Option.getOrElse(override.media, () => ""),
        features: Object.entries(override.features).map(([name, value]) => ({ name, value }))
      }).pipe(on)
    case "Offline":
    case "NetworkConditions":
      // Applied together, above
      return Effect.void
    case "CpuThrottling":
      return Emulation.setCPUThrottlingRate({ rate: override.rate }).pipe(on)
    case "ExtraHeaders":
      return Network.setExtraHTTPHeaders({ headers: override.headers }).pipe(on)
    case "JavaScriptEnabled":
      return Emulation.setScriptExecutionDisabled({ value: !override.enabled }).pipe(on)
    case "BypassCsp":
      return Page.setBypassCSP({ enabled: override.enabled }).pipe(on)
    case "Touch":
      return Emulation.setTouchEmulationEnabled({
        enabled: override.enabled,
        maxTouchPoints: override.maxTouchPoints
      }).pipe(on)
    case "FocusEmulation":
      return emulateFocus(target, override.enabled || target.page?.context.focusEmulated === true, on)
    case "CacheDisabled":
      return sendCache(target, cacheDisabled(state, target, effective), on)
    case "ServiceWorkersBypassed":
      return Network.setBypassServiceWorker({ bypass: override.bypassed }).pipe(on)
  }
}

/** Applies an override, reading first which renderer takes it where restoring it will need to know. */
const applyOverride = (
  state: State,
  target: TargetEntry,
  kind: Kind,
  effective: ReadonlyMap<Kind, Adapter.Override>,
  on?: Send
): Effect.Effect<void, Protocol.ProtocolError> => {
  const send = Effect.suspend(() => sendOverride(state, target, kind, effective, on))
  // A setup reads it itself, and a worker has no Emulation
  return on === undefined && target.renderer === undefined && effective.has(kind) && tracksRenderer(kind) &&
      (target.kind === "page" || target.kind === "iframe")
    // A target that can't answer fails the setting's own command
    ? readRenderer(target).pipe(Effect.ignore, Effect.andThen(send))
    : send
}

/**
 * Whether a target's HTTP cache is off: where the `CacheDisabled` override says so, or a request- or
 * response-phase intercept is in force for its page. Chromium looks in its HTTP cache after the request-stage
 * pause, so a request an intercept continues would be answered from the cache, never reaching the server.
 */
const cacheDisabled = (
  state: State,
  target: TargetEntry,
  effective: ReadonlyMap<Adapter.Override["_tag"], Adapter.Override>
) => {
  const override = effective.get("CacheDisabled")
  if (override?._tag === "CacheDisabled" && override.disabled) return true
  const where = placementOf(state, target)
  if (where === undefined) return false
  const intercepts = state.registry.intercepts(where)
  return intercepts.request.length > 0 || intercepts.response.length > 0
}

const sendCache = (target: TargetEntry, disabled: boolean, on: Send) =>
  Effect.suspend(() => {
    if (target.cacheDisabled !== "unknown" && disabled === (target.cacheDisabled ?? false)) return Effect.void
    target.cacheDisabled = disabled
    return Network.setCacheDisabled({ cacheDisabled: disabled }).pipe(
      on,
      Effect.tapError(() =>
        Effect.sync(() => {
          target.cacheDisabled = "unknown"
        })
      )
    )
  })

/**
 * The cache setting a declaration or its release changes, sent to a live target and confirmed, except while a
 * navigation is under way in it or a dialog is open on it. The renderer answers the command, and Chromium holds the
 * reply while a cross-document navigation is under way, same-origin or not, until the new document commits, and
 * while a dialog is open, until it closes: a route declared while the navigation waits on its server, or the dialog
 * on a handler, either of which may wait on the caller, would never return. So the wait for the reply ends once a
 * navigation is pending in the target or a dialog is open on it. The command, written before, takes effect at the
 * close of a dialog, but for a navigation only once the browser has handled the commit: by then the new document's
 * first script may have issued requests under the old setting, so a route declared mid-navigation may not keep that
 * document's earliest requests out of the HTTP cache. The
 * reply is awaited apart from the declaration, under the connection's own deadline for a command: one that fails
 * or never comes leaves the setting unknown, so the next change sends it again. A declaration that wants the value
 * a command still unanswered sent waits for that reply, by the same rule, rather than sending it again.
 */
const applyCache = (state: State, target: TargetEntry) => {
  // Until the navigation is pending in the target, a dialog is open on it, or the reply comes
  const until = (confirmed: Fiber.Fiber<void, Protocol.ProtocolError>) =>
    Effect.raceFirst(
      Fiber.join(confirmed),
      state.buffer.waitFor(() => navigationPending(state, target) || dialogOpen(state, target) || undefined)
    )
  return withOverrides(
    target,
    Effect.suspend(() => {
      if (crashedIframe(target)) {
        target.cacheDisabled = "unknown"
        ;(target.missedOverrides ??= new Set()).add("CacheDisabled")
        return Effect.succeed(Effect.void)
      }
      const wanted = cacheDisabled(state, target, state.registry.overrides(placementOf(state, target)!))
      // A declaration that wants the value an unconfirmed command sent waits for that command's reply too
      const outstanding = target.cacheConfirmation
      if (outstanding !== undefined && outstanding.disabled === wanted && target.cacheDisabled === wanted) {
        return Effect.succeed(until(outstanding.fiber))
      }
      let confirmation: Effect.Effect<void, Protocol.ProtocolError> = Effect.void
      return sendCache(
        target,
        wanted,
        (command) =>
          Effect.gen(function*() {
            // A connection already tearing down sets nothing more
            if (state.cleanupScope.state._tag === "Closed") return
            const reply = yield* target.session.start(command, state.cleanupScope).pipe(
              Operation.detached
            )
            const entry: { readonly disabled: boolean; fiber: Fiber.Fiber<void, Protocol.ProtocolError> } = {
              disabled: wanted,
              fiber: undefined!
            }
            entry.fiber = yield* reply.pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  target.cacheDisabled = "unknown"
                  if (
                    crashedIframe(target) &&
                    error.reason._tag === "SessionEnded" && error.reason.why === "crashed"
                  ) {
                    ;(target.missedOverrides ??= new Set()).add("CacheDisabled")
                  }
                }).pipe(
                  Effect.andThen(
                    error.reason._tag === "SessionEnded"
                      ? Effect.void
                      : Effect.logWarning("Failed to confirm the CDP cache setting", error)
                  )
                )
              ),
              Effect.asVoid,
              Effect.ensuring(Effect.sync(() => {
                if (target.cacheConfirmation === entry) target.cacheConfirmation = undefined
              })),
              Effect.forkIn(state.cleanupScope)
            )
            if (entry.fiber.pollUnsafe() === undefined) target.cacheConfirmation = entry
            confirmation = until(entry.fiber)
          })
      ).pipe(Effect.map(() => confirmation))
    })
  ).pipe(
    Effect.flatten,
    Effect.catchIf(
      (error) => error._tag === "ProtocolError" && error.reason._tag === "SessionEnded" && !Kit.isLost(error),
      () => Effect.void
    )
  )
}

// Two applications that overlap on a target would both remove the same identifier, which Chromium rejects the
// second time, and the identifier one of them added would be overwritten, its script left to run in every later
// document. So the registry is read under the target's permit, held until each identifier is recorded: in a new
// target's gate, until the gate's scope closes, after the replies.
//
// Outside a gate, the write runs to its end in a fiber the connection owns, apart from the operation that asked for
// it: each command waits for its reply under `Protocol.CommandTimeout`, not the operation's deadline, and the caller
// waits for the write only until its own deadline. A removal that gets no reply even then may or may not have taken
// effect, so its identifier is kept as unconfirmed, and each later write removes it again. Chromium's "Script not
// found" settles a removal as done: the permit keeps two removals of an identifier from overlapping. An add that gets
// no reply has no identifier to keep: if its reply comes late, the protocol client's late-reply handler removes the
// script it installed; if none ever comes, the script stays until the target ends, as Chromium has no command that
// lists a target's scripts. In a gate, a reply the gate's scope abandons goes to the same late-reply handler.
// A write that takes a script out can wait longer than `CommandTimeout`: its commands on a page that stays open wait
// past the removal's own wait, and the add in place of the removed script waits until it is answered.
const scriptLock = (target: TargetEntry) => target.scriptLock ??= Semaphore.makeUnsafe(1)

export const applyScripts = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  page: PageEntry,
  runImmediately?: boolean
) {
  const write = scriptLock(target).withPermits(1)(writeScripts(state, target, page, undefined, runImmediately)).pipe(
    Operation.detached
  )
  // A connection already tearing down cannot own a new fiber; its commands end with its transport.
  if (state.cleanupScope.state._tag === "Closed") return yield* write
  return yield* Fiber.join(yield* write.pipe(Effect.forkIn(state.cleanupScope)))
})

/** Whether a removal failed without an answer, so may still have taken effect. */
const unanswered = (target: TargetEntry, cause: Cause.Cause<Protocol.ProtocolError>) =>
  Cause.hasInterrupts(cause) ||
  Option.exists(
    Cause.findErrorOption(cause),
    (error) =>
      error.reason._tag === "NoReply" ||
      (!target.ended && error.reason._tag === "SessionEnded" && error.reason.why === "crashed")
  )

const scriptNotFound = (error: Protocol.ProtocolError) =>
  error.reason._tag === "Rejected" && error.reason.description === "Script not found"

/**
 * Removes an init script, recorded under `key` or unconfirmed, and updates the record by the answer. A removal waits
 * for its reply, so it is never staged: a new target's gate, a page with WebSocket routes included, starts with nothing
 * recorded or unconfirmed, and sends none.
 */
const removeScript = (target: TargetEntry, identifier: string, key?: string) =>
  Effect.suspend(() => {
    if (crashedIframe(target)) return Effect.fail(crashedError)
    const unconfirmed = target.unconfirmedScripts ??= new Set()
    const settled = Effect.sync(() => {
      unconfirmed.delete(identifier)
      target.scriptOwners?.delete(identifier)
      if (key !== undefined) target.scripts.delete(key)
    })
    return Page.removeScriptToEvaluateOnNewDocument({ identifier: identifier as Page.ScriptIdentifier }).pipe(
      Protocol.on(target.session),
      // Chromium also answers so for a removal it held until a navigation committed, though the script is gone
      Effect.catchIf(scriptNotFound, () => Effect.void),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? settled
          : unanswered(target, exit.cause)
          ? Effect.sync(() => {
            unconfirmed.add(identifier)
            if (key !== undefined) target.scripts.delete(key)
          })
          : Effect.void
      )
    )
  })

// Chromium has no command that replaces a script, and a document created between a removal and an add would get
// neither. So the new bundle is added before the old one is removed, and a document that runs both runs each script
// once, as shared bundles do.
//
// `Page.addScriptToEvaluateOnNewDocument` reaches only documents made after it, and a new tab has its blank document,
// main world included, before its setup reaches it, even paused. So a page target's first configuration also runs each
// script in that document (`runImmediately`). On a page that isn't held, that write comes after the initial sync
// (`targets.ts`): a script runs as it is added, and may wait on a pause the sync holds. A later write doesn't pass
// `runImmediately`, since an init script added to a page is for its later documents, and neither does a frame's: one
// paused has no document, and would answer only once it resumes.
const writeScripts = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  page: PageEntry,
  setup?: Setup,
  runImmediately = false
) {
  const bundles = state.registry.bundles(placement(page), true)
  // No removal depends on another, so each is sent whatever becomes of the rest, all at once, and the first failure
  // is the write's
  const removals = yield* Effect.forEach(
    [
      ...Array.from(target.unconfirmedScripts ?? [], (identifier) => removeScript(target, identifier)),
      ...Array.from(target.scripts)
        .filter(([key]) => !bundles.has(key))
        .map(([key, identifier]) => removeScript(target, identifier, key))
    ],
    Effect.exit,
    { concurrency: "unbounded" }
  )
  let failed = removals.find(Exit.isFailure)
  const owners = target.scriptOwners ??= new Map<string, ReadonlyArray<Adapter.RegistrationId>>()
  /** Whether a script holds one whose registration has been released. */
  const holdsReleased = (identifier: string) => {
    const registered = new Set(state.registry.all().map((entry) => entry.id))
    return owners.get(identifier)?.some((id) => !registered.has(id)) === true
  }
  for (const [key, bundle] of bundles) {
    const stale = target.scripts.get(key)
    // After a failure, only what a release still needs is sent: a bundle that holds a released script is replaced
    if (failed !== undefined && (stale === undefined || !holdsReleased(stale))) continue
    if (bundle.hostBridges !== undefined) {
      if (setup === undefined && crashedIframe(target)) return yield* Effect.fail(crashedError)
      // The bridge's bindings go before its capture script, which calls them; a paused page queues them with the
      // rest of its setup, so they reach the page before it resumes.
      const bindings = yield* HostBridge.prepare(state, target, bundle.hostBridges, setup === undefined)
      if (setup !== undefined) { for (const binding of bindings) yield* setup.send(binding) }
    }
    const previous = target.scripts.get(key)
    const command = Page.addScriptToEvaluateOnNewDocument({
      source: bundle.source,
      ...(runImmediately ? { runImmediately } : {}),
      ...(bundle.world._tag === "Isolated" ? { worldName: WorldNames.wire(state.worlds, bundle.world.name) } : {})
    })
    const record = (identifier: string) => {
      target.scripts.set(key, identifier)
      owners.set(identifier, bundle.declarations)
    }
    if (setup !== undefined) {
      yield* setup.send(command, ({ identifier }) => record(identifier))
      continue
    }
    if (crashedIframe(target)) return yield* Effect.fail(crashedError)
    const releasing = previous !== undefined && holdsReleased(previous)
    // The add that takes a released script's place waits until it is answered, as while a dialog is open: given up
    // on, it would be undone by its late reply, and removing the released script would leave the target with neither
    const added = yield* command.pipe(
      Protocol.on(target.session),
      releasing ? Effect.provideService(ProtocolClient.CommandFloor, SetupWait.untilEnded) : (self) => self,
      Effect.exit
    )
    if (Exit.isFailure(added)) {
      // The old bundle stays in force, unless it holds a script whose registration has been released
      if (releasing) {
        // The add's failure is the one to report: a removal that goes unanswered is sent again by the next write
        yield* removeScript(target, previous, key).pipe(Effect.ignore)
      }
      return yield* Effect.failCause((failed ?? added).cause)
    }
    record(added.value.identifier)
    if (previous === undefined) continue
    // Kept as unconfirmed until Chromium answers, so a removal that fails is sent again by the next write
    const unconfirmed = target.unconfirmedScripts ??= new Set()
    unconfirmed.add(previous)
    const removed = yield* Effect.exit(removeScript(target, previous))
    if (Exit.isFailure(removed)) failed ??= removed
  }
  if (failed !== undefined) return yield* Effect.failCause(failed.cause)
})

/**
 * Attaches a second session to a page or frame Strider already has, from the browser's session, or `undefined` when
 * it has ended again. The fold recognizes the attach by its target, which it sees before the reply; each attach is
 * counted, so one begun before the fold sees an earlier one still has both recognized. The count is taken back only
 * when no session is coming: Chromium refuses the attach, or the browser's session ends. A command that timed out
 * can still attach, and its event must be recognized then, or the fold would take the session for a new page. The
 * count is kept past the target's end, because a replacement frame can attach under the same target id while an old
 * attach is still outstanding.
 */
const attachSide = Effect.fnUntraced(function*(state: State, target: TargetEntry) {
  const pending = () => state.sidesAttaching.get(target.targetId) ?? 0
  state.sidesAttaching.set(target.targetId, pending() + 1)
  const attached = yield* Target.attachToTarget({ targetId: target.targetId as Target.TargetID, flatten: true }).pipe(
    Protocol.on(state.root()),
    Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
      if (outcome === "success") return
      if (pending() > 1) state.sidesAttaching.set(target.targetId, pending() - 1)
      else state.sidesAttaching.delete(target.targetId)
    })
  )
  return state.control.received(attached.sessionId as string as Protocol.SessionKey)
})

/**
 * Gives a dedicated worker in a cross-site iframe a second session that only listens to its network messages.
 * Chromium ends the sessions it attached itself as the iframe's page is left, while the worker still runs: an answer
 * the worker reads then would be heard by none. One attached through the browser's session stays, until Chromium ends
 * the worker. Nothing waits on it.
 */
export const listenBeside = (state: State, target: TargetEntry) => {
  state.listenedWorkers.add(target.targetId)
  return Effect.gen(function*() {
    const session = yield* attachSide(state, target)
    if (session === undefined) return void state.listenedWorkers.delete(target.targetId)
    state.listenerSessions.set(session, target.targetId)
    // It reads no bodies, so Chromium need keep none for it
    yield* Network.enable({ maxTotalBufferSize: 0, maxResourceBufferSize: 0 }).pipe(Protocol.on(session), Effect.ignore)
  }).pipe(
    // Refused: the worker is gone
    Effect.catch(() => Effect.sync(() => void state.listenedWorkers.delete(target.targetId))),
    Operation.detached,
    Effect.forkIn(state.cleanupScope, { startImmediately: true })
  )
}

/**
 * A session other than a target's own closed on it, which reset its media and network state though that session set
 * neither: the settings in force are sent again.
 */
export const sideSessionClosed = (state: State, target: TargetEntry) =>
  Effect.sync(() => state.buffer.start(restoreSettings(state, target, anySessionKinds)))

const detachSide = (state: State, target: TargetEntry, side: ProtocolClient.Session) =>
  Target.detachFromTarget({ sessionId: side.key as string as Target.SessionID }).pipe(
    Protocol.on(state.root()),
    Effect.ignore,
    Effect.tap(() => sideSessionClosed(state, target))
  )

/** A failure of a second session to a target, whose end says nothing of the target's own. */
class SideSessionFailure extends Data.TaggedError("SideSessionFailure")<{ readonly error: Protocol.ProtocolError }> {}

/** For a caller to which a second session's failure is as any other. */
const eitherSession = <A, E, R>(effect: Effect.Effect<A, E | SideSessionFailure, R>) =>
  effect.pipe(
    Effect.catchIf(
      (error): error is SideSessionFailure => error instanceof SideSessionFailure,
      (failure) => Effect.fail(failure.error)
    )
  )

/** A command's failure on the way to a target that is gone, as one sent on the target's own session fails then. */
const sideFailure = (target: TargetEntry, error: Protocol.ProtocolError) =>
  new SideSessionFailure({
    error: error.reason._tag !== "SessionEnded" && (target.ended || Kit.isTargetGone(error))
      ? new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) })
      : error
  })

const sessionGone = new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "detached" }) })

/**
 * A round trip to the target's renderer that a navigation doesn't hold back. Chromium's browser process handles
 * `Target.setAutoAttach`, and answers it once the renderer has, over the pipe a `Runtime.evaluate` would have
 * travelled; a navigation that commits meanwhile has it answer at the commit. It goes on a second session: sent again
 * on the target's own, it would have Chromium remove that session's auto-attach and add it back, and a worker started
 * in between wouldn't be held for its gate. The filter attaches nothing.
 *
 * The connection owns the second session, from its attach to its detach: an attach can answer after the caller has
 * stopped waiting, and the detach is cleanup, so neither runs under the caller's deadline. The caller waits only for
 * the `setAutoAttach` answer, holding the target's `autoAttachLock`, and fails as that command or the attach did.
 */
const roundTripPastNavigation = (state: State, target: TargetEntry) =>
  autoAttachLock(target).withPermits(1)(Effect.suspend(() => {
    // A connection already tearing down cannot own a new fiber, and answers nothing more
    if (state.cleanupScope.state._tag === "Closed") {
      return Effect.fail(new SideSessionFailure({ error: sessionGone }))
    }
    const answered = Deferred.makeUnsafe<void, SideSessionFailure>()
    const givenUp = Deferred.makeUnsafe<void>()
    let side: ProtocolClient.Session | undefined
    let detached = false
    // Starts the detach, once, without waiting for it: it is written before this returns
    const detach = Effect.suspend(() => {
      if (side === undefined || detached) return Effect.void
      detached = true
      return detachSide(state, target, side).pipe(
        Operation.detached,
        Effect.interruptible,
        Effect.forkIn(state.cleanupScope, { startImmediately: true })
      )
    })
    const roundTrip = Effect.gen(function*() {
      side = yield* attachSide(state, target)
      if (side === undefined) return yield* Effect.fail(sessionGone)
      // The caller stopped waiting while the session was being attached
      if (Deferred.isDoneUnsafe(givenUp)) return
      yield* Effect.raceFirst(
        side.sendSequenced(
          Target.setAutoAttach({
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
            filter: [{ exclude: true }]
          })
        ).pipe(Effect.andThen(Deferred.succeed(answered, undefined))),
        Deferred.await(givenUp)
      )
    }).pipe(
      Effect.catch((error) => Deferred.fail(answered, sideFailure(target, error))),
      // Only the connection's close interrupts it
      Effect.onInterrupt(() => Deferred.fail(answered, new SideSessionFailure({ error: sessionGone }))),
      // The caller detaches too: whichever comes first once the session is known
      Effect.ensuring(Effect.suspend(() => Deferred.isDoneUnsafe(givenUp) ? detach : Effect.void)),
      Operation.detached
    )
    return roundTrip.pipe(
      Effect.forkIn(state.cleanupScope),
      Effect.andThen(Deferred.await(answered)),
      Effect.ensuring(Deferred.succeed(givenUp, undefined).pipe(Effect.andThen(detach)))
    )
  }))

/**
 * Enables the interceptor on a page or frame target that had none, and waits until the target's documents have it:
 * until the target answers a command sent after the reply, which travels behind the interceptor's loaders. While the
 * model has a navigation in flight, Chromium holds a command's answer back, so the wait is for a round trip that the
 * navigation doesn't hold (`roundTripPastNavigation`). A dialog holds both, and its script resumes before the
 * loaders, so a route added while a dialog is open, on a page with no route yet, can miss the request the page's
 * script starts as that dialog returns.
 *
 * The browser gives the interceptor to the documents it has taken in. A document a frame has committed, but the
 * browser hasn't yet taken in, keeps the loaders its commit carried, and the answer doesn't tell. The browser says it
 * took a document in with `Network.policyUpdated`, ordered with the reply on the session: one after the reply means
 * a document may have gone without, so the target gets the same command again, until a pass sees none.
 *
 * An open dialog, a crashed out-of-process iframe, and a newer write that disables interception (`Fetch.disable`)
 * each end the wait at once, or skip it. When a newer `Fetch.enable` has superseded this write and
 * `Network.policyUpdated` arrived after its reply, returns `false` so the caller re-syncs against the newer write
 * instead of resending stale patterns.
 */
const interceptorInstalled = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  enable: ReturnType<typeof Fetch.enable>,
  superseded: () => boolean,
  disabled: () => boolean,
  disabling: Effect.Effect<void>
) {
  const stopped = () => crashedIframe(target) || dialogOpen(state, target)
  const navigating = () =>
    [...state.navigations.values()].some((navigation) => !navigation.sameDocument && navigation.frame.owner === target)
  const roundTrip = Effect.gen(function*() {
    if (!navigating()) {
      const answered = yield* Effect.raceFirst(
        target.session.sendSequenced(Runtime.evaluate({ expression: "0" })).pipe(Effect.as(true)),
        state.buffer.waitFor(() => navigating() || undefined).pipe(Effect.as(false))
      )
      if (answered) return
    }
    // A crashed page fails the commands on its own session, not those on a second one
    yield* Effect.raceFirst(
      roundTripPastNavigation(state, target),
      state.buffer.waitFor(() => (target.kind === "page" && rendererGone(target)) || undefined).pipe(
        Effect.andThen(Effect.fail(crashedError))
      )
    )
  })
  while (true) {
    const { received } = yield* target.session.sendSequenced(enable)
    if (stopped() || disabled()) return true
    yield* Effect.raceFirst(
      roundTrip,
      Effect.raceFirst(state.buffer.waitFor(() => stopped() || undefined).pipe(Effect.asVoid), disabling)
    )
    // Every event received before the answer has been folded by the time it returns
    if (stopped() || disabled() || (target.policyUpdated ?? -1) <= received) return true
    if (superseded()) return false
  }
})

/**
 * Per-target state for `Fetch.enable`/`Fetch.disable` writes. `target.intercepts`, `desired`, and `inFlight` are
 * updated before sending so an overlapping write with a different key does not match a stale key or block behind an
 * earlier reply, while a concurrent caller asking for the same key waits for the in-flight write to settle and retries
 * if it failed. `desired` records whether the latest write wants interception enabled or disabled, so a superseded
 * `Fetch.enable` only skips its renderer round trip when the target is being disabled.
 */
interface InterceptWriteState {
  latest: number
  desired: "enabled" | undefined
  fetch: "enabled" | "unknown" | undefined
  inFlight: {
    readonly write: number
    readonly key: string
    readonly done: Deferred.Deferred<void>
  } | undefined
  /** Completed by the next write that disables interception, then replaced. */
  disabling: Deferred.Deferred<void>
}

const interceptWrites = new WeakMap<TargetEntry, InterceptWriteState>()

const applyIntercepts = (
  state: State,
  target: TargetEntry,
  page: PageEntry,
  on?: Send,
  takenOver = false
) =>
  writeIntercepts(
    state,
    target,
    placement(page),
    page.context,
    on ?? ((command) => command.pipe(Protocol.on(target.session), Effect.asVoid)),
    on === undefined,
    takenOver
  )

/**
 * Sends a page's or frame's interception again, unchanged, for the documents its session has taken over since it was
 * last sent, or that it shows again: a frame that joined its page's process, and a document restored from the
 * back/forward cache, which the commands sent while it was cached didn't reach. A target with nothing to intercept
 * sends nothing.
 */
export const handBackIntercepts = (state: State, target: TargetEntry, page: PageEntry) =>
  Effect.suspend(() => {
    if (target.ended || page.ended) return Effect.void
    target.intercepts = "pending"
    return eitherSession(applyIntercepts(state, target, page, undefined, true))
  })

const writeIntercepts = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  where: Declarations.Placement,
  context: ContextEntry,
  on: Send,
  live = false,
  // Whether the session has documents its enabled interceptor hasn't reached, ones taken over or restored, so it is
  // waited for again
  takenOver = false
) {
  let tracking = interceptWrites.get(target)
  if (tracking === undefined) {
    tracking = {
      latest: 0,
      desired: undefined,
      fetch: undefined,
      inFlight: undefined,
      disabling: Deferred.makeUnsafe()
    }
    interceptWrites.set(target, tracking)
  }
  while (true) {
    const intercepts = state.registry.intercepts(where)
    const proxyAuth = context.proxy?.credentials !== undefined
    const challenges = state.registry.challenges(where)
    const carrying = [...state.carried.values()].some((entry) => entry.target === target)
    // A chain credentials were sent for keeps its challenges answered here until its final response headers arrive,
    // it fails, or its target ends, so a later challenge is cancelled and the page gets the server's response, even
    // once the route that answered has gone or only matched an earlier hop: without the interceptor, Chromium fails
    // the request with `net::ERR_INVALID_AUTH_CREDENTIALS`
    const attempting = [...(state.credentialsAttempted.get(credentialsScope(target))?.values() ?? [])].some((entry) =>
      entry === target
    )
    // Chromium fetches a shared worker's main script through the session of the frame that created the worker, as a
    // request of type `Other`, and builds the worker's loader once that script has been fetched: a `Fetch.enable` on
    // the worker's own session that reaches the browser later is answered but never applied, so the worker's requests
    // go past every route for its whole life (crbug.com/40154954, Chromium 155). Where a route could want a worker's
    // request, a frame's session pauses `Other` requests as they start, so the worker's script can be held until
    // the worker's interception is in place (`Obligations`); any other `Other` request goes on at once. Where a
    // pattern already pauses every request as it starts, the script is paused anyway, and nothing is added
    const everyRequest = proxyAuth || carrying || attempting ||
      [...intercepts.request, ...intercepts.auth].some((pattern) => /^\*+$/.test(pattern))
    const holdsWorkerScripts = (target.kind === "page" || target.kind === "iframe") &&
      intercepts.request.length > 0 && !everyRequest
    // A challenge is asked about only for a request intercepted as it starts: an auth pattern pauses there too, and
    // the request goes on at once unless a request-phase intercept wants it. Where challenges are paused, every
    // document is, a pause a page's load hardly notices; pausing every request would cost each of them a round trip
    // (QUIRKS.md, Q254)
    const patterns = [
      ...[
        ...new Set([...intercepts.request, ...intercepts.auth, ...(proxyAuth || carrying || attempting ? ["*"] : [])])
      ]
        .map((urlPattern) => ({
          urlPattern,
          requestStage: "Request" as const
        })),
      ...(holdsWorkerScripts
        ? [{ urlPattern: "*", resourceType: "Other" as const, requestStage: "Request" as const }]
        : []),
      // An iframe's own document request is paused too, so a move to its parent's renderer is seen coming (`Moving`)
      ...(challenges || (target.kind === "iframe" && intercepts.request.length > 0 && !everyRequest)
        ? [{ urlPattern: "*", resourceType: "Document" as const, requestStage: "Request" as const }]
        : []),
      ...intercepts.response.map((urlPattern) => ({ urlPattern, requestStage: "Response" as const }))
    ]
    const handleAuthRequests = intercepts.auth.length > 0 || challenges || proxyAuth || attempting
    const key = JSON.stringify({ patterns, holdsWorkerScripts, handleAuthRequests })
    if (key === target.intercepts) {
      if (tracking.inFlight !== undefined && tracking.inFlight.key === key) {
        yield* Deferred.await(tracking.inFlight.done)
        continue
      }
      return
    }
    // Enabled only while a pattern needs it, since Chromium slows every request while its interceptor is installed,
    // whatever it pauses. Enabled from disabled, the reply comes before the page has the interceptor: Chromium sends
    // the frame its new loaders one way, so a request the page starts meanwhile goes past. A command the page answers
    // after the reply travels behind those loaders, so a live target's declaration waits for one, and enables again
    // when the browser took in a committed document after the reply, which kept its own loaders. A worker's
    // loaders come by another route that no command is known to follow, so a worker keeps its interceptor
    // installed from its start, with a pattern no request matches (QUIRKS.md, Q46 and Q103). Holding a worker's
    // script needs a request intercept, so its pattern is never what a disabled target would have kept
    const worker = target.kind !== "page" && target.kind !== "iframe"
    // A pause from an added catch-all or worker-script pattern can arrive as soon as the command is sent, before its
    // reply, and can keep arriving until a narrowing `Fetch.enable` or `Fetch.disable` is acknowledged. Writes can
    // overlap, as a declaration's and a gate's or a carried header's do, so each is tracked by the order it was sent;
    // a `Fetch.disable` is a write that drops both patterns
    const writes = target.interceptWrites ??= {
      sent: 0,
      acknowledged: 0,
      acknowledgedHolds: false,
      acknowledgedAll: false,
      inFlightHolds: new Set(),
      inFlightAll: new Set()
    }
    const tracked = <A, E, R>(command: Effect.Effect<A, E, R>) => {
      const write = ++writes.sent
      if (holdsWorkerScripts) writes.inFlightHolds.add(write)
      if (everyRequest) writes.inFlightAll.add(write)
      target.holdsWorkerScripts = writes.acknowledgedHolds || writes.inFlightHolds.size > 0
      target.catchesAllRequests = writes.acknowledgedAll || writes.inFlightAll.size > 0
      return command.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            writes.inFlightHolds.delete(write)
            writes.inFlightAll.delete(write)
            if (Exit.isSuccess(exit) && write > writes.acknowledged) {
              writes.acknowledged = write
              writes.acknowledgedHolds = holdsWorkerScripts
              writes.acknowledgedAll = everyRequest
            }
            target.holdsWorkerScripts = writes.acknowledgedHolds || writes.inFlightHolds.size > 0
            target.catchesAllRequests = writes.acknowledgedAll || writes.inFlightAll.size > 0
          })
        )
      )
    }
    const send = <A, E, R>(
      command: (
        superseded: () => boolean,
        disabled: () => boolean,
        disabling: Deferred.Deferred<void>
      ) => Effect.Effect<A, E, R>,
      settled: "enabled" | undefined
    ) =>
      Effect.uninterruptibleMask((restore) => {
        const write = ++tracking.latest
        const done = Deferred.makeUnsafe<void>()
        const flight = { write, key, done }
        tracking.inFlight = flight
        tracking.desired = settled
        if (settled === undefined) {
          Deferred.doneUnsafe(tracking.disabling, Effect.void)
          tracking.disabling = Deferred.makeUnsafe()
        }
        tracking.fetch = "unknown"
        target.intercepts = key
        const disabled = () => tracking.desired === undefined
        return tracked(restore(command(() => tracking.latest !== write, disabled, tracking.disabling))).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (tracking.inFlight === flight) tracking.inFlight = undefined
              if (tracking.latest === write) {
                if (Exit.isSuccess(exit)) {
                  tracking.fetch = settled
                } else {
                  tracking.fetch = "unknown"
                  target.intercepts = "pending"
                }
              }
              Deferred.doneUnsafe(done, Effect.void)
            })
          )
        )
      })
    if (patterns.length === 0 && !worker) {
      if (tracking.fetch === undefined) {
        tracking.latest++
        tracking.desired = undefined
        tracking.inFlight = undefined
        target.intercepts = key
        return
      }
      yield* send(() => Fetch.disable().pipe(on, Effect.as(true)), undefined)
      return
    }
    const enable = Fetch.enable({
      patterns: patterns.length > 0 ? patterns : [{ urlPattern: nothing, requestStage: "Request" as const }],
      handleAuthRequests
    })
    const alreadyEnabled = tracking.fetch === "enabled"
    // A crashed out-of-process frame has no renderer to answer `Runtime.evaluate` and no live document to catch up,
    // so `Fetch.enable` goes directly to the browser process.
    if (
      !(yield* send(
        (superseded, disabled, disabling) =>
          live && !worker && (!alreadyEnabled || takenOver) && !rendererGone(target) && target.cached !== true
            ? interceptorInstalled(state, target, enable, superseded, disabled, Deferred.await(disabling))
            : enable.pipe(on, Effect.as(true)),
        "enabled"
      ))
    ) {
      // The newer write that superseded this one may not wait, so this one is sent again
      if (takenOver) target.intercepts = "pending"
      continue
    }
    return
  }
})

/**
 * Pauses every request on `target` while a redirect chain there carries a continue's header change, or was sent
 * credentials and still awaits its final response headers, so each later hop can carry the change, or have its
 * challenge cancelled, whatever its URL, and goes back to the declared patterns once none does (for credentials,
 * at `Network.responseReceived`, failure, or target end). Only a page that changed a request's headers or answered
 * a challenge pays for it, and only while that window lasts, except for a moving iframe's first request, whose
 * redirects only the browser's session pauses: every page pays until it is answered (`Moving`). A change whose page
 * aborted the request, or committed another document, lasts until a later pause finds Chromium without it
 * (`carried.ts`).
 */
export const carryIntercepts = (state: State, target: TargetEntry) =>
  target.kind === "worker" || target.page === undefined || (rendererGone(target) && target.kind !== "iframe")
    ? Effect.void
    : withOverrides(target, eitherSession(applyIntercepts(state, target, target.page)))

const bodyCollectionLock = (target: TargetEntry) => target.bodyCollectionLock ??= Semaphore.makeUnsafe(1)

type SendBodyCollection = (
  command: ReturnType<typeof Network.configureDurableMessages>,
  written: () => void,
  applied: () => void
) => Effect.Effect<void, Protocol.ProtocolError>

/** Writes through a paused target's own writer, whose write isn't told apart from its reply. */
const sendBodyCollection = (on: Send): SendBodyCollection => (command, written, applied) =>
  on(command).pipe(Effect.tap(() =>
    Effect.sync(() => {
      written()
      applied()
    })
  ))

/** Writes to a running target, saying when the command is written, which its reply can be long after. */
const sendRunningBodyCollection = (target: TargetEntry): SendBodyCollection => (command, written, applied) =>
  Effect.suspend(() =>
    crashedIframe(target)
      ? Effect.fail(crashedError)
      : target.session.sendOrdered([command], written).pipe(Effect.tap(() => Effect.sync(applied)))
  )

// Durable messages keep held bodies in the browser past the next navigation (QUIRKS.md, Q160). Disabling
// them restores incremental streaming for subsequent responses in Chromium. Already buffered bodies can remain.
const writeBodyCollection = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  where: Declarations.Placement,
  send: SendBodyCollection,
  running = true
) {
  const owner = streamOwner(state, target)
  if (owner !== undefined) {
    if (state.registry.bodyStreams(where)) state.bodyStreams.add(owner)
    else state.bodyStreams.delete(owner)
  }
  const limit = state.registry.heldBodyLimit(where)
  const desired = Option.isSome(limit) ? limit.value : undefined
  // What the adapter keeps is bounded by the largest collection, streamed ones included
  const kept = state.registry.bodyLimit(where, "response")
  if (Option.isNone(kept)) InFlight.free(state, target)
  else InFlight.limit(state, target, kept.value)
  if (target.durableMessages === desired) return
  // A target still paused has no request under way, and those it starts come after the write
  // A write left unconfirmed may never have reached the browser, which then still buffers
  const switching = running && (target.durableMessages === undefined || target.durableMessages === "unknown") &&
      desired !== undefined
    ? { limit: Option.getOrElse(kept, () => desired) }
    : undefined
  target.switchingBodies = switching
  let sent = false
  const write = Effect.gen(function*() {
    if (switching !== undefined) {
      const streamed = owner !== undefined && state.bodyStreams.has(owner)
      yield* InFlight.keepUnderWay(state, target, switching.limit, streamed)
    }
    target.durableMessages = "unknown"
    const command = Network.configureDurableMessages(
      desired === undefined ? {} : { maxTotalBufferSize: 10 * desired, maxResourceBufferSize: desired }
    )
    yield* send(command, () => {
      sent = true
      if (desired !== undefined) InFlight.unbuffer(state, target)
    }, () => {
      target.durableMessages = desired
      if (desired === undefined) target.unbuffering = undefined
    })
  })
  yield* switching === undefined ? write : write.pipe(Effect.ensuring(Effect.sync(() => {
    const unmark = () => {
      if (target.switchingBodies === switching) target.switchingBodies = undefined
    }
    if (!sent) return unmark()
    // A reply can come before the events read ahead of it have folded, so a request among them still counts
    state.buffer.start(
      Effect.suspend(() => target.session.drainObserved).pipe(Effect.ensuring(Effect.sync(unmark)))
    )
  })))
  yield* writeBodyMirror(state, target, desired)
})

// Chromium keeps no body for a response a service worker makes while durable messages are on: `Network.getResponseBody`
// on the target's session knows the request but finds no data for it (recorded on Chromium 155). Streaming it
// (`Network.streamResourceContent`) doesn't help, since with durable messages on it returns only what arrives after
// the command reaches the renderer, which a small body or a document has usually all received by then. Turning
// durable messages off would bring these bodies back, but every other body would then end with its document. A
// second session on the target, with `Network.enable` and no durable messages, keeps them as a session without
// durable messages does, in the renderer, up to the same sizes, so each is read from it as its request finishes and
// kept (`readWorkerBody` in `network.ts`). The renderer drops them at the frame's next commit, so a navigation that
// commits before that read reaches the browser still loses the body.
//
// Only a page or out-of-process frame that collects bodies in a context where a service worker has attached gets
// one, since a second session costs every body a second copy and every network event a second report. Strider holds
// each service worker it attaches before its script runs until its gate is written (`workerGate` in `targets.ts`),
// which first gives the context's collecting pages their mirrors, a page whose durable-messages write still awaits
// its reply included, at the limit currently declared for it, so no service worker of the context answers a request
// before they are there; a page that starts collecting, or is created, in such a context gets one with its
// collection. A mirror stays until the collection ends, through the worker's stops and restarts.
//
// What is waited for is the browser's reply to `Target.attachToTarget` and the write of the mirror's
// `Network.enable`, never its reply, which a paused page's renderer gives only once the page resumes. Chromium
// receives that `Network.enable` before the worker's or the page's resume. A popup's renderer applies it only after
// its initial document has loaded, while it applies the auto-attached session's commands before that document
// commits (recorded on Chromium 155), so a popup's initial document, when a service worker serves it, has no body.
// The attach runs in a fiber of its own, so a declaration interrupted in between still leaves `mirrorAttach` for its
// release to wait on and detach. The browser detaches a mirror when its target ends.
const mirrored = (target: TargetEntry) =>
  (target.kind === "page" || target.kind === "iframe") && target.page?.context.serviceWorker === true

const writeBodyMirror = Effect.fnUntraced(function*(state: State, target: TargetEntry, limit: number | undefined) {
  if (target.kind !== "page" && target.kind !== "iframe") return
  if (limit === undefined) {
    if (target.mirrorAttach !== undefined) yield* Deferred.await(target.mirrorAttach)
    const mirror = target.bodyMirror
    target.mirrorAttach = undefined
    target.bodyMirror = undefined
    if (mirror?.key === undefined) return
    yield* detachSide(state, target, mirror)
    return
  }
  if (!mirrored(target)) return
  if (target.mirrorAttach === undefined) {
    const done = Deferred.makeUnsafe<void>()
    target.mirrorAttach = done
    state.buffer.start(attachMirror(state, target, limit).pipe(Effect.ensuring(Deferred.done(done, Exit.void))))
    return yield* Deferred.await(done)
  }
  yield* Deferred.await(target.mirrorAttach)
  // A changed limit resizes the mirror's buffers
  if (target.bodyMirror !== undefined) yield* writeMirrorEnable(state, target.bodyMirror, limit)
})

/** Writes the mirror's `Network.enable`, sized as durable messages are, and returns once it is written. */
const writeMirrorEnable = (state: State, mirror: ProtocolClient.Session, limit: number) =>
  Effect.suspend(() => {
    const written = Deferred.makeUnsafe<void>()
    state.buffer.start(
      mirror.sendOrdered(
        [Network.enable({ maxResourceBufferSize: limit, maxTotalBufferSize: 10 * limit })],
        () => Deferred.doneUnsafe(written, Effect.void)
      ).pipe(Effect.ensuring(Deferred.done(written, Exit.void)))
    )
    return Deferred.await(written)
  })

const attachMirror = Effect.fnUntraced(function*(state: State, target: TargetEntry, limit: number) {
  // Best effort: a page whose mirror couldn't be attached keeps its bodies as one with none does
  const session = Option.getOrUndefined(yield* Effect.option(attachSide(state, target)))
  if (session === undefined || target.ended) return
  target.bodyMirror = session
  yield* writeMirrorEnable(state, session, limit)
})

/**
 * Gives the collecting pages and frames of a service worker's context their body mirrors, before the worker resumes
 * (`workerGate` in `targets.ts`), and marks the context so pages that collect later get one too. A popup still
 * waiting for the debugger gets its mirror here too, but applies it only after its initial document has loaded.
 */
export const mirrorForServiceWorker = (state: State, worker: TargetEntry) =>
  Effect.suspend(() => {
    const context = state.workerContexts.get(worker)
    if (context === undefined) return Effect.void
    context.serviceWorker = true
    // A page whose durable messages are being written ("unknown", as when its setup's reply hasn't come back yet)
    // gets its mirror at the limit currently declared for it, since the write's own call to `writeBodyMirror` ran
    // before the context had a service worker; a later change of the limit resizes the mirror
    const collecting = [...state.targets.values()].flatMap((target): Array<readonly [TargetEntry, number]> => {
      if (target.ended || !mirrored(target) || target.page!.context !== context) return []
      if (typeof target.durableMessages === "number") return [[target, target.durableMessages]]
      if (target.durableMessages !== "unknown") return []
      const limit = state.registry.heldBodyLimit(placement(target.page!))
      return Option.isSome(limit) ? [[target, limit.value]] : []
    })
    return Effect.forEach(
      collecting,
      ([target, limit]) => writeBodyMirror(state, target, limit),
      { concurrency: "unbounded", discard: true }
    )
  })

const keepBodies = (
  state: State,
  target: TargetEntry,
  where: Declarations.Placement,
  on?: Send
) =>
  bodyCollectionLock(target).withPermits(1)(
    writeBodyCollection(
      state,
      target,
      where,
      on === undefined ? sendRunningBodyCollection(target) : sendBodyCollection(on)
    )
  )

// Read the registry only after acquiring the target's permit, and retain it across every command.
// Release can then confirm restoration only after earlier configuration has finished writing.
const withOverrides = <A, E, R>(target: TargetEntry, effect: Effect.Effect<A, E, R>) => {
  const lock = target.overrideLock ??= Semaphore.makeUnsafe(1)
  return lock.withPermits(1)(effect)
}

/**
 * The kinds a new target is configured with: those declared for its page, focus emulation where its context
 * holds it for its life, even when no declaration of it remains, and the cache setting where an intercept turns
 * the cache off.
 */
const kindsFor = (
  state: State,
  page: PageEntry,
  overrides: ReadonlyMap<Adapter.Override["_tag"], Adapter.Override>
) => {
  const kinds = [...overrides.keys()]
  if (page.context.focusEmulated === true && !overrides.has("FocusEmulation")) kinds.push("FocusEmulation")
  if (!overrides.has("CacheDisabled")) {
    const intercepts = state.registry.intercepts(placement(page))
    if (intercepts.request.length > 0 || intercepts.response.length > 0) kinds.push("CacheDisabled")
  }
  return kinds
}

/** The browser window that holds a page target, read once and kept. */
const windowOf = (state: State, target: TargetEntry) =>
  target.windowId !== undefined
    ? Effect.succeed(target.windowId)
    : BrowserCdp.getWindowForTarget({ targetId: target.targetId as Target.TargetID }).pipe(
      Protocol.on(state.root()),
      Effect.map(({ windowId }) => {
        target.windowId = windowId
        return windowId
      })
    )

type Dimensions = { readonly width: number; readonly height: number }

/**
 * A popup's original dimensions, decided at its gate, or undefined for a page with no opener, which measures its
 * own. Chromium starts a tab's renderer at its opener's layout, which is the override's while the opener emulates a
 * viewport, and lays it out at its window's size only once the override is cleared, so a popup's gate measures a
 * size it may never return to. Only a page of its window says what that size is: a window that `window.open` opens
 * as a popup holds no tabs, so a popup that shares its window with another page of its context is a tab, and tabs
 * in one window have one size. It takes that page's recorded dimensions. A popup alone in its window, beside no page
 * with recorded dimensions, or whose window can't be read has unknown dimensions (null), so its restore clears the
 * override without confirming it.
 */
const popupBaseline = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  page: PageEntry
): Effect.fn.Return<Dimensions | null | undefined> {
  if (page.openerId === undefined) return undefined
  const own = yield* windowOf(state, target).pipe(Effect.option)
  if (Option.isNone(own)) return null
  const others = [...state.targets.values()].filter((other) =>
    other !== target && other.kind === "page" && !other.ended && other.page !== undefined &&
    other.page.context === page.context && other.viewport !== undefined && other.viewport !== null
  )
  const windows = yield* Effect.forEach(
    others,
    (other) => windowOf(state, other).pipe(Effect.option),
    { concurrency: "unbounded" }
  )
  const mate = others.find((_, index) => {
    const window = windows[index]!
    return Option.isSome(window) && window.value === own.value
  })
  return mate?.viewport ?? null
})

/**
 * How much taller than its page headless Chromium makes a popup's window, chosen from `Browser.getVersion`'s user
 * agent, or undefined when the browser is headed or its platform is unmeasured. Measured by
 * `Browser.getWindowForTarget` at a popup's gate on Chromium 155: 34 px on Linux (popup location bar) and 62 px on
 * macOS (28 px window titlebar plus 34 px popup location bar), and as wide as asked, for sizes within the screen.
 */
export const popupWindowFrameFor = (userAgent: string): number | undefined => {
  if (!userAgent.includes("HeadlessChrome")) return undefined
  if (userAgent.includes("Macintosh")) return 62
  if (userAgent.includes("Linux") && !userAgent.includes("Android")) return 34
  return undefined
}

/**
 * The size a popup's opener asked `window.open` for, confirmed by the popup's window: in a window other than its
 * opener's, the oldest of the opener's requests whose width is the window's and whose height is the window's less
 * `state.popupWindowFrame`. Requests before it opened no popup, as a call the browser blocked, or one this popup's
 * window doesn't fit, and are dropped. A browser without a measured popup frame (headed or an unmeasured platform), a
 * tab in its opener's window, a popup whose window fits none, as one the browser clamped to the screen, or one whose
 * own or live opener's window can't be read, has none.
 */
const confirmedSize = Effect.fnUntraced(function*(state: State, target: TargetEntry, page: PageEntry) {
  const frame = state.popupWindowFrame
  if (frame === undefined) return undefined
  const opener = page.openerId === undefined ? undefined : state.targetsById.get(page.openerId)
  const queue = opener?.page?.windowOpens
  if (opener === undefined || queue === undefined || queue.length === 0) return undefined
  const window = yield* BrowserCdp.getWindowForTarget({ targetId: target.targetId as Target.TargetID }).pipe(
    Protocol.on(state.root()),
    Effect.option
  )
  if (Option.isNone(window)) return undefined
  target.windowId = window.value.windowId
  const theirs = opener.windowId === undefined && opener.ended
    ? Option.none()
    : yield* windowOf(state, opener).pipe(Effect.option)
  if (Option.isSome(theirs) ? theirs.value === window.value.windowId : !opener.ended) return undefined
  const { width, height } = window.value.bounds
  const index = queue.findIndex((asked) => asked.width === width && asked.height + frame === height)
  if (index === -1) return undefined
  return queue.splice(0, index + 1)[index]
})

/**
 * What a dedicated worker starts with, from its page's declarations: its cache setting, by the rule a page's
 * follows, and its user agent and languages, which set its `navigator.languages` and the headers of its requests.
 * Chromium takes its locale, time zone and `navigator.userAgent` from its page, but not its languages. Each is one
 * command, written before it resumes with its other domains' (`workerGate`).
 */
export const configureDedicatedWorker = (
  state: State,
  target: TargetEntry,
  on: Send
): ReadonlyArray<Effect.Effect<void, Protocol.ProtocolError>> => {
  const where = placementOf(state, target)
  if (where === undefined) return []
  const overrides = state.registry.overrides(where)
  return [
    sendCache(target, cacheDisabled(state, target, overrides), on),
    ...(overrides.has("UserAgent") || overrides.has("Locale")
      ? [workerOverride(state, target, "UserAgent", overrides, on)]
      : [])
  ]
}

/**
 * The overrides a worker takes from its context or page: those of its network, which it makes requests on. Its
 * user agent and languages go through the Network domain, as a worker has no Emulation.
 */
const workerOverride = (
  state: State,
  target: TargetEntry,
  kind: Adapter.Override["_tag"],
  effective: ReadonlyMap<Adapter.Override["_tag"], Adapter.Override>,
  on: Send = (command) => command.pipe(Protocol.on(target.session), Effect.asVoid)
): Effect.Effect<void, Protocol.ProtocolError> => {
  switch (kind) {
    case "Offline":
    case "NetworkConditions":
    case "ExtraHeaders":
    case "CacheDisabled":
      return applyOverride(state, target, kind, effective, on)
    case "UserAgent":
    case "Locale": {
      const userAgent = effective.get("UserAgent")
      const locale = effective.get("Locale")
      return Network.setUserAgentOverride({
        ...userAgentFields(userAgent),
        ...(locale?._tag === "Locale" ? { acceptLanguage: locale.locale } : {})
      }).pipe(on)
    }
    default:
      return Effect.void
  }
}

/**
 * What a service or shared worker gets before it resumes, from its context's declarations: its routes, network
 * emulation, extra headers, user agent, cache setting and body collection, so its first request, a script import
 * included, is made under them. Each is one command, returned apart so the gate writes them all, with its other
 * domains' and its resume, in order before any reply (`workerGate`): nothing here awaits the worker, which answers
 * only once it runs. `interceptsWritten` runs on every exit of the routes' command, its reply, its failure or its
 * interruption, or at once where the worker has no context to take them from.
 */
export const configureWorker = (
  state: State,
  target: TargetEntry,
  on: Send,
  interceptsWritten: Effect.Effect<void> = Effect.void
): ReadonlyArray<
  Effect.Effect<void, Protocol.ProtocolError>
> => {
  const where = placementOf(state, target)
  const context = state.workerContexts.get(target)
  if (where === undefined || context === undefined) return [interceptsWritten]
  const overrides = state.registry.overrides(where)
  const kinds = new Set(overrides.keys())
  kinds.add("CacheDisabled")
  // The user agent and locale are one command, and offline and throttling one pair of commands
  if (kinds.has("Locale")) kinds.delete("UserAgent")
  const offline = overrides.get("Offline")
  const conditions = overrides.get("NetworkConditions")
  kinds.delete("Offline")
  kinds.delete("NetworkConditions")
  return [
    writeIntercepts(state, target, where, context, on).pipe(eitherSession, Effect.ensuring(interceptsWritten)),
    ...(offline === undefined && conditions === undefined ? [] : networkCommands(
      target.session,
      offline?._tag === "Offline" && offline.offline,
      conditions?._tag === "NetworkConditions" ? conditions : undefined,
      on
    )),
    ...[...kinds].map((kind) => workerOverride(state, target, kind, overrides, on)),
    keepBodies(state, target, where, on)
  ]
}

/**
 * What a new page or frame gets before its scripts run: the declarations in force for its page. The bundles are
 * written last. In a new page's blank document each runs as it is added (`writeScripts`), so everything a script
 * can set off, such as a request a route is to see, has to be in force by then. A page that isn't held for the
 * debugger gets none here: its events are held while this runs, a pause its script waits on with them, so the gate
 * writes them once its sync is over (`targets.ts`).
 */
export const configureTarget = Effect.fnUntraced(
  function*(state: State, target: TargetEntry, page: PageEntry, setup?: Setup) {
    if (setup === undefined) {
      yield* Effect.all([
        withOverrides(
          target,
          Effect.suspend(() => {
            const overrides = state.registry.overrides(placement(page))
            return Effect.forEach(
              kindsFor(state, page, overrides),
              (kind) => kind === "Viewport" ? Effect.void : applyOverride(state, target, kind, overrides),
              {
                discard: true
              }
            )
          })
        ),
        // Viewport has its own permit and fresh registry read. Its renderer wait must not
        // hold up locale or other overrides, including when this target is still configuring.
        target.kind !== "page"
          ? Effect.void
          : (target.viewportLock ??= Semaphore.makeUnsafe(1)).withPermits(1)(
            Effect.gen(function*() {
              target.windowSize = yield* confirmedSize(state, target, page)
              const overrides = state.registry.overrides(placement(page))
              if (overrides.has("Viewport")) yield* applyViewport(state, target, overrides)
            })
          )
      ], { concurrency: "unbounded", discard: true })
    } else {
      yield* Effect.all([
        Effect.gen(function*() {
          yield* (target.overrideLock ??= Semaphore.makeUnsafe(1)).takeScoped(1)
          const overrides = state.registry.overrides(placement(page))
          const kinds = kindsFor(state, page, overrides)
          // Written ahead of the settings, so Chromium answers it before them. A session can still end with the answer
          // unread, which leaves the renderer asked for and unknown
          if ((target.kind === "page" || target.kind === "iframe") && kinds.some(tracksRenderer)) {
            target.rendererAsked = true
            yield* setup.read(Runtime.getIsolateId(), (reply) => {
              target.renderer = reply?.id
            })
          }
          yield* Effect.forEach(
            kinds,
            (kind) => kind === "Viewport" ? Effect.void : applyOverride(state, target, kind, overrides, setup.send),
            {
              discard: true
            }
          )
        }),
        Effect.gen(function*() {
          yield* (target.viewportLock ??= Semaphore.makeUnsafe(1)).takeScoped(1)
          // Kept whether or not the context has a viewport now, so one it declares later keeps this size too
          target.windowSize = yield* confirmedSize(state, target, page)
          const override = state.registry.overrides(placement(page)).get("Viewport")
          if (override?._tag !== "Viewport") {
            return
          }
          const size = overrideSize(state, target, override)
          const baseline = yield* popupBaseline(state, target, page)
          if (baseline !== undefined) {
            target.viewport = baseline
          } else {
            // Queued before the override, with nothing awaited before resume: a page whose first request is routed
            // gets its renderer only once that request runs, after it resumes. It reads what the restore compares,
            // `innerWidth` and `innerHeight`: the layout viewport's client size leaves out a scrollbar, and at a
            // fractional device scale rounds 1 px away. It reads the main world, where no page script has run before
            // the page resumes. A renderer that answers only after the override applies, as the headless shell does,
            // shows the override in its size or its screen: the override sets the screen, a desktop one sets the size
            // too, and a mobile one may lay the page out at another size. Either can't be told from a page of that
            // size or screen, so either, and any reading that isn't four sizes, leaves the dimensions unknown.
            target.viewport = null
            yield* setup.read(
              Runtime.evaluate({
                expression: "[innerWidth, innerHeight, screen.width, screen.height]",
                returnByValue: true
              }),
              (reply) => {
                const value = reply?.result.value
                const valid = Array.isArray(value) && value.length === 4 &&
                  value.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
                const late = valid &&
                  ((value[0] === size.width && value[1] === size.height) ||
                    (value[2] === size.width && value[3] === size.height))
                target.viewport = valid && !late ? { width: value[0], height: value[1] } : null
              }
            )
          }
          yield* setup.send(Emulation.setDeviceMetricsOverride(deviceMetrics(override, size)))
        })
      ], { concurrency: "unbounded", discard: true })
    }
    // Taken here and written under last, so a script declared from here on waits for the gate to end
    if (setup !== undefined) yield* scriptLock(target).takeScoped(1)
    yield* eitherSession(applyIntercepts(state, target, page, setup?.send))
    if (setup === undefined) yield* keepBodies(state, target, placement(page))
    else {
      yield* bodyCollectionLock(target).takeScoped(1)
      yield* writeBodyCollection(
        state,
        target,
        placement(page),
        (command, written, applied) => setup.send(command, applied).pipe(Effect.tap(() => Effect.sync(written))),
        false
      )
    }
    // An out-of-process frame's chooser opens in its own target, which intercepts it as a page's does
    if (state.registry.fileChooser(placement(page)) && choosesFiles(target)) {
      const command = Page.setInterceptFileChooserDialog({ enabled: true })
      yield* setup === undefined ? liveRenderer(target)(command) : setup.send(command)
    }
    // A page target is configured once, so this, or the gate's write after its sync, is its first write of scripts
    if (setup !== undefined) yield* writeScripts(state, target, page, setup, target.kind === "page")
    else if (target.kind !== "page") {
      yield* applyScripts(state, target, page)
      target.configured = true
    }
  }
)

/** Records a declaration added, updated, or released while an out-of-process frame's renderer is gone. */
const noteMissed = (target: TargetEntry, declaration: Adapter.Declaration): void => {
  if (target.kind !== "iframe") return
  switch (declaration._tag) {
    case "Override":
      ;(target.missedOverrides ??= new Set()).add(declaration.override._tag)
      return
    case "Intercept":
      ;(target.missedOverrides ??= new Set()).add("CacheDisabled")
      return
    case "InitScript":
      target.missedScripts = true
      return
    case "FileChooser":
      target.missedFileChooser = true
      return
    case "BodyCollection":
      target.missedBodyCollection = true
      return
    case "Challenges":
    case "Downloads":
    case "ConsoleArguments":
      return
  }
}

/**
 * Handles a declaration added, updated, or released while a target's renderer is gone. A dying page target waits on
 * `afterDelivery` to end its session and receives nothing. For a crashed out-of-process frame, renderer-side changes
 * are recorded for `reconcileTarget` on reload, while `Fetch.enable`/`Fetch.disable` run immediately in the browser
 * process so routes and challenge handling take effect on the first recovery navigation.
 */
const applyWhileCrashed = (state: State, declaration: Adapter.Declaration, target: TargetEntry) => {
  if (target.kind !== "iframe" || target.ended || target.page === undefined) return Effect.void
  noteMissed(target, declaration)
  if (declaration._tag === "Intercept" || declaration._tag === "Challenges") {
    return eitherSession(applyIntercepts(state, target, target.page))
  }
  return Effect.void
}

/**
 * Reconciles a crashed out-of-process frame target with its page's current declarations after reload (`reloaded` in
 * targets.ts). A target that was never configured (already crashed at connect) gets full `configureTarget` plus any
 * overrides added and removed while crashed; one already configured replays current and missed overrides, reconciles
 * scripts only when changed while crashed, diffs intercepts, and replays file chooser and body collection as needed.
 * Each missed marker is cleared only after its write succeeds so a second crash mid-reload preserves what remains.
 */
export const reconcileTarget = Effect.fnUntraced(function*(state: State, target: TargetEntry, page: PageEntry) {
  // A reload can bring another renderer
  target.renderer = undefined
  if (!target.configured) {
    const extra = new Set(target.missedOverrides ?? [])
    yield* configureTarget(state, target, page)
    yield* withOverrides(
      target,
      Effect.suspend(() => {
        const overrides = state.registry.overrides(placement(page))
        for (const kind of kindsFor(state, page, overrides)) {
          extra.delete(kind)
          target.missedOverrides?.delete(kind)
        }
        return Effect.forEach(
          extra,
          (kind) =>
            (kind === "Viewport"
              ? Effect.void
              : Effect.suspend(() => {
                if (kind === "CacheDisabled") target.cacheDisabled = "unknown"
                return applyOverride(state, target, kind, overrides)
              })).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    if (kind === "CacheDisabled") target.cacheDisabled = "unknown"
                  })
                ),
                Effect.tap(() => Effect.sync(() => target.missedOverrides?.delete(kind)))
              ),
          { discard: true }
        )
      })
    )
    target.missedScripts = undefined
    target.missedFileChooser = undefined
    target.missedBodyCollection = undefined
    target.configured = true
    return
  }
  yield* withOverrides(
    target,
    Effect.suspend(() => {
      const overrides = state.registry.overrides(placement(page))
      const kinds = new Set<Adapter.Override["_tag"]>([
        ...kindsFor(state, page, overrides),
        ...(target.missedOverrides ?? [])
      ])
      if (kinds.has("CacheDisabled") || target.cacheDisabled === true || target.cacheDisabled === "unknown") {
        kinds.add("CacheDisabled")
        target.cacheDisabled = "unknown"
      }
      return Effect.forEach(
        kinds,
        (kind) =>
          (kind === "Viewport" ? Effect.void : applyOverride(state, target, kind, overrides)).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                if (kind === "CacheDisabled") target.cacheDisabled = "unknown"
              })
            ),
            Effect.tap(() => Effect.sync(() => target.missedOverrides?.delete(kind)))
          ),
        { discard: true }
      )
    })
  )
  if (target.missedScripts) {
    yield* applyScripts(state, target, page)
    target.missedScripts = undefined
  }
  yield* eitherSession(applyIntercepts(state, target, page))
  if (target.missedFileChooser || state.registry.fileChooser(placement(page))) {
    if (choosesFiles(target)) {
      yield* Page.setInterceptFileChooserDialog({ enabled: state.registry.fileChooser(placement(page)) }).pipe(
        liveRenderer(target)
      )
    }
    target.missedFileChooser = undefined
  }
  const where = placement(page)
  yield* bodyCollectionLock(target).withPermits(1)(Effect.gen(function*() {
    if (target.durableMessages !== undefined || target.missedBodyCollection) {
      target.durableMessages = "unknown"
    } else if (Option.isNone(state.registry.heldBodyLimit(where)) && !state.registry.bodyStreams(where)) {
      return
    }
    yield* writeBodyCollection(state, target, where, sendRunningBodyCollection(target))
    target.missedBodyCollection = undefined
  }))
})

/** A target whose documents open file choosers: a page, or an out-of-process frame. */
const choosesFiles = (target: TargetEntry) => target.kind === "page" || target.kind === "iframe"

const targetsInScope = (state: State, scope: Adapter.DeclarationScope) =>
  [...state.targets.values()].filter((target) => {
    if (target.ended || target.kind === "other") return false
    // A cached worker is set up at its document's restore (`adoptWorkers` in `targets.ts`), under what's then declared
    if (target.kind === "worker" && target.cached === true) return false
    const where = placementOf(state, target)
    return where !== undefined && Declarations.covers(scope, where)
  })

const applyToTarget = (state: State, declaration: Adapter.Declaration, target: TargetEntry) => {
  // A service or shared worker takes what its network needs, from its context
  if (pageless(target)) return applyToWorker(state, declaration, target)
  const page = target.page!
  // A dedicated worker keeps a cache setting, user agent and languages of its own, and takes no other declaration
  // through here
  if (target.kind === "worker") {
    if (
      declaration._tag === "Intercept" ||
      (declaration._tag === "Override" && declaration.override._tag === "CacheDisabled")
    ) return applyCache(state, target)
    if (
      declaration._tag === "Override" &&
      (declaration.override._tag === "UserAgent" || declaration.override._tag === "Locale")
    ) {
      const kind = declaration.override._tag
      return withOverrides(
        target,
        Effect.suspend(() => workerOverride(state, target, kind, state.registry.overrides(placement(page))))
      )
    }
    return Effect.void
  }
  switch (declaration._tag) {
    case "InitScript":
      return applyScripts(state, target, page)
    case "Intercept":
      return applyIntercepts(state, target, page).pipe(Effect.andThen(applyCache(state, target)))
    case "Challenges":
      return applyIntercepts(state, target, page)
    case "Override":
      if (declaration.override._tag === "Viewport") {
        return viewport(state, target, state.registry.overrides(placement(page)))
      }
      if (declaration.override._tag === "CacheDisabled") return applyCache(state, target)
      return withOverrides(
        target,
        Effect.suspend(() =>
          applyOverride(state, target, declaration.override._tag, state.registry.overrides(placement(page)))
        )
      )
    case "FileChooser":
      return choosesFiles(target)
        ? Page.setInterceptFileChooserDialog({ enabled: state.registry.fileChooser(placement(page)) }).pipe(
          liveRenderer(target)
        ) :
        Effect.void
    case "BodyCollection":
      return keepBodies(state, target, placement(page))
    // The console handler reads the registry as each message arrives
    case "Downloads":
    case "ConsoleArguments":
      return Effect.void
  }
}

/** A service or shared worker's interception, as its context's declarations say. */
const workerIntercepts = (state: State, target: TargetEntry) =>
  Effect.suspend(() => {
    const where = placementOf(state, target)
    const context = state.workerContexts.get(target)
    return where === undefined || context === undefined
      ? Effect.void
      : writeIntercepts(
        state,
        target,
        where,
        context,
        (command) => command.pipe(Protocol.on(target.session), Effect.asVoid)
      )
  })

const applyToWorker = (state: State, declaration: Adapter.Declaration, target: TargetEntry) => {
  const where = placementOf(state, target)
  if (where === undefined) return Effect.void
  const on: Send = (command) => command.pipe(Protocol.on(target.session), Effect.asVoid)
  switch (declaration._tag) {
    case "Intercept":
      return workerIntercepts(state, target).pipe(Effect.andThen(applyCache(state, target)))
    case "Challenges":
      return workerIntercepts(state, target)
    case "Override":
      if (declaration.override._tag === "CacheDisabled") return applyCache(state, target)
      return withOverrides(
        target,
        Effect.suspend(() =>
          workerOverride(state, target, declaration.override._tag, state.registry.overrides(where), on)
        )
      )
    case "BodyCollection":
      return keepBodies(state, target, where)
    default:
      return Effect.void
  }
}

/** The page or context a declaration names, which fails as `Gone` where it has ended. Never waits on a page's sync. */
const liveScope = (state: State, scope: Adapter.DeclarationScope): Effect.Effect<unknown, Adapter.AdapterError> =>
  scope._tag === "Page"
    ? pageNow(state, scope.page)
    : scope._tag === "UserContext"
    // A context being disposed of takes nothing more, though it's listed until the browser has answered
    ? Effect.filterOrFail(
      contextOf(state, scope.context),
      (context) => !context.disposed,
      () => Kit.gone({ _tag: "UserContext" }, new L1Target.UserContextRemoved({}))
    )
    : Effect.void

/**
 * Settles a failed write of a declaration to one target. A target or page that ended takes nothing more, so it's
 * skipped, unless it's the own target of the page the declaration names, or the connection or the model was lost.
 */
const writeFailed = (
  state: State,
  scope: Adapter.DeclarationScope,
  target: TargetEntry,
  failed: Protocol.ProtocolError | SideSessionFailure,
  skip: Effect.Effect<void>
): Effect.Effect<void, Adapter.AdapterError> => {
  const side = failed._tag === "SideSessionFailure"
  const error = side ? failed.error : failed
  const page = target.page
  const own = page !== undefined && target === page.target
  const skippable = !Kit.isLost(error) && !(scope._tag === "Page" && own)
  // A second session's end says nothing of the target's: only the target's own state does
  if (skippable && (target.ended || (!side && Kit.endedAlone(error)))) return skip
  const failure = Effect.fail(Kit.protocolError(error))
  if (page === undefined) return failure
  return failure.pipe(
    reportingGone(state, page, own && !side),
    Effect.catch((reported) =>
      // Another page's end leaves a context's or the browser's declaration to the rest
      skippable && reported.reason._tag === "Gone" && page.ended ? skip : Effect.fail(reported)
    )
  )
}

// A page in its initial sync discards the events received before the frame tree's reply, so a declaration writes
// to it only once that reply is in: one sent before could pause a request that no one continues, which also keeps
// Chromium from answering the tree. It doesn't wait for the rest of the sync, which can be held up by a dialog or
// the renderer. A release doesn't wait at all, since what it sends causes no events the model needs.
const applyDeclaration = (state: State, declaration: Adapter.Declaration, scope: Adapter.DeclarationScope) =>
  Effect.suspend(() => {
    let skipped = false
    const skip = Effect.sync(() => {
      skipped = true
    })
    return Effect.forEach(targetsInScope(state, scope), (target) => {
      if (target.ended) return skip
      // A frame target whose renderer is gone answers no renderer commands, though `Fetch.enable`/`Fetch.disable`
      // run in the browser process and apply immediately. Wait until the browser has said whether its renderer is
      // live (unless already known gone), then apply browser-process Fetch writes directly while recording
      // renderer-side declarations so `reconcileTarget` applies them after the frame reloads (`reloaded` in
      // targets.ts).
      const write = Effect.suspend(() => {
        if (target.ended) return skip
        const effect = rendererGone(target)
          ? applyWhileCrashed(state, declaration, target)
          : applyToTarget(state, declaration, target)
        return effect.pipe(
          Effect.catchIf(
            (error) =>
              crashedIframe(target) &&
              error._tag === "ProtocolError" && error.reason._tag === "SessionEnded" && error.reason.why === "crashed",
            () => Effect.sync(() => noteMissed(target, declaration))
          ),
          Effect.catchTags({
            ProtocolError: (error) => writeFailed(state, scope, target, error, skip),
            SideSessionFailure: (failure) => writeFailed(state, scope, target, failure, skip)
          })
        )
      })
      if (rendererGone(target)) return write
      const read = target.kind === "iframe"
        ? (target.rendererChecked ??= Deferred.makeUnsafe())
        : target.page?.treeRead
      return read === undefined || Deferred.isDoneUnsafe(read)
        ? write
        : Deferred.await(read).pipe(Effect.andThen(write))
    }, {
      concurrency: "unbounded",
      discard: true
    }).pipe(
      // What was skipped may have been the page or context the declaration names
      Effect.andThen(Effect.suspend(() => skipped ? Effect.asVoid(liveScope(state, scope)) : Effect.void)),
      Effect.tap(() => restoreOtherPages(state, declaration, scope))
    )
  })

const releaseDeclaration = (state: State, declaration: Adapter.Declaration, scope: Adapter.DeclarationScope) =>
  Effect.forEach(targetsInScope(state, scope), (target) => {
    const gone = rendererGone(target)
    const applied = (gone
      ? applyWhileCrashed(state, declaration, target)
      : applyToTarget(state, declaration, target)).pipe(
        eitherSession,
        Effect.tapError((error) =>
          crashedIframe(target) &&
            error.reason._tag === "SessionEnded" && error.reason.why === "crashed"
            ? Effect.sync(() => noteMissed(target, declaration))
            : Effect.void
        )
      )
    const release = (!gone && declaration._tag === "Override" && declaration.override._tag === "Viewport" &&
        target.page !== undefined
      ? Effect.gen(function*() {
        const record = yield* Operation.record
        return yield* record.bound(
          applied.pipe(Effect.interruptible),
          () => Option.some("The renderer did not restore the viewport dimensions")
        )
      }).pipe(
        Operation.named("Adapter.restoreViewport", { attributes: { "browser.page.id": target.page!.id } }),
        Operation.detached
      )
      : applied).pipe(releaseErrors)
    const bridge = declaration._tag === "InitScript" ? declaration.hostBridge : undefined
    const unbound = bridge === undefined || gone ? Effect.void : HostBridge.unbind(state, target, bridge)
    // Before the script: a document created between the two then runs it without a binding, and is taken out with
    // the others, rather than keep a binding no script takes off its global
    return unbound.pipe(Effect.andThen(releaseOn(state, target, release)))
  }, { concurrency: "unbounded", discard: true }).pipe(
    Effect.tap(() => restoreOtherPages(state, declaration, scope))
  )

/** A context's download behavior, as the declarations in force say. */
export const applyDownloads = (state: State, context: ContextEntry) =>
  contextLock(context).withPermits(1)(Effect.suspend(() => {
    if (context.disposed) return Effect.void
    const behavior = state.registry.downloads(context.id)
    return BrowserCdp.setDownloadBehavior({
      behavior: Option.isNone(behavior) ? "default" : behavior.value._tag === "Allow" ? "allowAndName" : "deny",
      ...(Option.isSome(behavior) && behavior.value._tag === "Allow" ? { downloadPath: behavior.value.directory } : {}),
      ...(context.browserContextId === undefined
        ? {}
        : { browserContextId: context.browserContextId as BrowserCdp.BrowserContextID }),
      eventsEnabled: true
    }).pipe(Protocol.on(state.root()))
  }))

/** Notes an override whose release was skipped because its context was to be removed, for `restoreContext`. */
const retire = (state: State, scope: Adapter.DeclarationScope, declaration: Adapter.Declaration) => {
  if (declaration._tag !== "Override" || scope._tag !== "UserContext") return
  const context = state.contexts.get(scope.context)
  if (context !== undefined) (context.retiredOverrides ??= new Map()).set(declaration.override._tag, declaration)
}

/**
 * What the declarations in force say, sent again to a context's targets, after a removal the browser refused left
 * in place a context whose declarations' releases were skipped because it was to go. Each target's interception,
 * cache setting and file chooser are reset on their own, and each override whose release was skipped is released
 * as it would have been: a reset that fails is logged and the others still run.
 */
export const restoreContext = (state: State, context: ContextEntry) => {
  const scope: Adapter.DeclarationScope = { _tag: "UserContext", context: context.id }
  const overrides = [...(context.retiredOverrides?.values() ?? [])]
  context.retiredOverrides = undefined
  return Effect.all([
    Effect.forEach(
      targetsInScope(state, scope),
      (target) => {
        if (rendererGone(target)) {
          if (target.kind === "iframe" && target.page !== undefined) {
            ;(target.missedOverrides ??= new Set()).add("CacheDisabled")
            target.missedFileChooser = true
            return applyIntercepts(state, target, target.page).pipe(eitherSession, releaseErrors)
          }
          return Effect.void
        }
        // Each reset stands alone: one that fails is logged and leaves the others to run
        return Effect.all([
          target.kind === "worker"
            ? Effect.void
            : pageless(target)
            ? workerIntercepts(state, target).pipe(eitherSession, releaseErrors)
            : applyIntercepts(state, target, target.page!).pipe(eitherSession, releaseErrors),
          applyCache(state, target).pipe(releaseErrors),
          choosesFiles(target)
            ? Page.setInterceptFileChooserDialog({
              enabled: state.registry.fileChooser(placement(target.page!))
            }).pipe(
              liveRenderer(target),
              Effect.tapError((error) =>
                crashedIframe(target) &&
                  error.reason._tag === "SessionEnded" && error.reason.why === "crashed"
                  ? Effect.sync(() => {
                    target.missedFileChooser = true
                  })
                  : Effect.void
              ),
              releaseErrors
            )
            : Effect.void
        ], { discard: true })
      },
      { concurrency: "unbounded", discard: true }
    ),
    Effect.forEach(overrides, (declaration) => releaseDeclaration(state, declaration, scope), { discard: true })
  ], { concurrency: "unbounded", discard: true })
}

const releaseErrors = <A>(effect: Effect.Effect<A, Protocol.ProtocolError | Deadline.Timeout>) =>
  effect.pipe(
    Effect.catchIf(
      (error) => error._tag === "ProtocolError" && error.reason._tag === "SessionEnded",
      () => Effect.void
    ),
    Effect.catch((error) =>
      Effect.gen(function*() {
        ;(yield* Cleanup.Unconfirmed)()
        yield* Effect.logWarning("Failed to release CDP declaration", error)
      })
    )
  )

export const declare = Effect.fnUntraced(function*(
  state: State,
  scope: Adapter.DeclarationScope,
  declaration: Adapter.Declaration
) {
  yield* liveScope(state, scope)
  // A page's bridge is gated through its context's gates, which prepare for each target only the bridges that
  // cover it; each registration holds the gates until its scope closes, whichever scope it was declared at
  if (declaration._tag === "InitScript" && declaration.hostBridge !== undefined && scope._tag !== "Browser") {
    const context = scope._tag === "UserContext"
      ? state.contexts.get(scope.context)
      : state.pages.get(scope.page)?.context
    if (context !== undefined) yield* installHostBridgeGates(context, yield* Effect.scope, declaration.workers)
  }
  // Looked up in the same step that registers it: a page or context can end while the bridge's gates are installed
  yield* liveScope(state, scope)
  const id = state.ids.registration()
  state.registry.add(scope, declaration, id)
  const downloadsIn = () =>
    scope._tag === "UserContext"
      ? [state.contexts.get(scope.context)].filter((context) => context !== undefined)
      : [...state.contexts.values()]
  if (declaration._tag === "Downloads" && declaration.behavior._tag === "Allow") {
    for (const context of downloadsIn()) {
      if (!context.isDefault) context.keepsEndedFrames = true
    }
  }
  const registrationContext = yield* Effect.context<never>()
  yield* Scope.addFinalizer(
    yield* Effect.scope,
    Effect.gen(function*() {
      const caller = yield* Operation.current
      const confirm = yield* Cleanup.Confirm
      const handoff = yield* Cleanup.Handoff
      const unconfirmed = yield* Cleanup.Unconfirmed
      // Registry removal is synchronous, before any caller stops waiting or prior settings are restored.
      state.registry.remove(id)
      const retiring = "retiring" in declaration && declaration.retiring?.() === true
      // A context left open no longer needs its ended frames once no declaration gives its downloads a directory,
      // whatever the browser's reset below comes to; one retiring keeps them until it is removed
      if (declaration._tag === "Downloads" && !retiring) {
        for (const context of downloadsIn()) {
          if (Option.isNone(downloadDirectory(state, context.id))) forgetRetiredFrames(state, context)
        }
      }
      const release = retiring
        // The context is removed right after: undoing the declaration would only add a round trip, or for a
        // viewport a wait on a renderer that may never report its size again
        ? Effect.sync(() => retire(state, scope, declaration))
        : declaration._tag === "Downloads"
        ? Effect.forEach(
          scope._tag === "UserContext"
            ? [state.contexts.get(scope.context)].filter((context) => context !== undefined)
            : [...state.contexts.values()],
          (context) => applyDownloads(state, context).pipe(releaseErrors),
          { discard: true }
        )
        : releaseDeclaration(state, declaration, scope)
      const boundedRelease = handoff
        ? Effect.gen(function*() {
          const record = yield* Operation.record
          yield* record.bound(release.pipe(Effect.interruptible))
        }).pipe(
          Operation.apart("Browser.handoff.release", Duration.seconds(1)),
          Effect.catchCause((cause) =>
            Effect.sync(unconfirmed).pipe(
              Effect.andThen(Effect.logWarning("Handoff could not confirm CDP declaration release", cause))
            )
          )
        )
        : release
      const work = boundedRelease.pipe(
        Operation.detached,
        Effect.provideContext(registrationContext),
        // The closing caller's, not the registration's: they decide how long the page is waited for
        Effect.provideService(Cleanup.Confirm, confirm),
        Effect.provideService(Cleanup.Handoff, handoff),
        Effect.provideService(Cleanup.Unconfirmed, unconfirmed),
        Effect.interruptible
      )
      // A connection already tearing down cannot own a new fiber; finish before its transport is released.
      if (state.cleanupScope.state._tag === "Closed") return yield* work
      const cleanup = yield* work.pipe(Effect.forkIn(state.cleanupScope))
      const joined = Fiber.await(cleanup).pipe(
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Effect.sync(unconfirmed).pipe(
              Effect.andThen(Effect.logWarning("CDP declaration cleanup ended without confirmation", exit.cause))
            )
        )
      )
      if (confirm || Option.isNone(caller) || handoff) return yield* joined
      // The browser work survives this wait; expiration does not interrupt its connection-owned lifetime.
      yield* caller.value.bound(joined.pipe(Effect.interruptible)).pipe(
        Effect.catchTag("Timeout", () => Effect.void)
      )
    })
  )
  const applying = declaration._tag === "Downloads"
    ? Effect.forEach(
      downloadsIn(),
      (context) =>
        Kit.protocol(applyDownloads(state, context)).pipe(
          // A context removed meanwhile takes nothing more; the others are still written
          Effect.catch((error) =>
            (context.disposed || !state.contexts.has(context.id)) &&
              !(error.reason._tag === "Protocol" && Kit.isLost(error.reason.error))
              ? Effect.void
              : Effect.fail(error)
          )
        ),
      { discard: true }
    ).pipe(
      // A disposed context was written nothing
      Effect.andThen(Effect.suspend(() => Effect.asVoid(liveScope(state, scope))))
    )
    : applyDeclaration(state, declaration, scope)
  // A page or context that went while being written to is why it failed
  yield* applying.pipe(
    Effect.catch((error) => liveScope(state, scope).pipe(Effect.andThen(Effect.fail(error))))
  )
  return id
})
