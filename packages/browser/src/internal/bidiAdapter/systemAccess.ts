/**
 * Firefox's privileged channel, kept to two things WebDriver BiDi lacks: whether a tab runs scripts, and canceling a
 * download in progress.
 *
 * WebDriver BiDi has no command Firefox implements to turn scripts off (`emulation.setScriptingEnabled`), nor any
 * command to cancel a download, so a launch that names `allowSystemAccess` starts Firefox with
 * `--remote-allow-system-access`, and this module runs a few fixed scripts in the browser window's chrome context:
 * one that checks the internals they rely on are there, for each of the two apart, so a missing one refuses only
 * what needs it; one that sets a tab's `BrowsingContext.allowJavascript` and reads it back; one that adds or removes
 * an observer that sets it on every new tab of a user context before its first document; and one that finds a
 * download in Firefox's download list and discards it with `Download.finalize(true)`. Nothing else runs there.
 *
 * @internal
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Semaphore from "effect/Semaphore"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import * as Cleanup from "./cleanup.ts"
import type { NavigableEntry, State } from "./state.ts"

/** What the connection found: no channel, the channel with what it needs, or the channel missing an internal. */
export type Status =
  | { readonly _tag: "NotAllowed" }
  | { readonly _tag: "Present"; readonly chrome: BrowsingContext.BrowsingContext }
  | { readonly _tag: "Missing"; readonly internal: string; readonly version: string; readonly needs: string }

export const notAllowed: Status = { _tag: "NotAllowed" }

/** What the connection found for each use of the channel, checked apart. */
export interface Access {
  readonly scripts: Status
  readonly downloads: Status
}

export const noAccess: Access = { scripts: notAllowed, downloads: notAllowed }

/** The hint a refusal gives: why the switch isn't there. */
export const hint = (status: Status) => status._tag === "Missing" ? missingHint(status) : notAllowedHint

/** The hint a refusal gives when the launch didn't name the option. */
export const notAllowedHint =
  "Firefox doesn't implement emulation.setScriptingEnabled; launch with Firefox.LaunchOptions.allowSystemAccess to turn scripts off through Firefox's own switch"

/** The hint a cancel's refusal gives when the launch didn't name the option. */
export const cancelNotAllowedHint =
  "WebDriver BiDi has no command to cancel a download; launch with Firefox.LaunchOptions.allowSystemAccess to cancel through Firefox's own download list"

/** The hint a cancel's refusal gives: why the channel can't cancel. */
export const cancelHint = (status: Status) => status._tag === "Missing" ? missingHint(status) : cancelNotAllowedHint

/** The limitation a `Missing` status gives, naming the internal, the Firefox version, and what needs it. */
export const missingHint = ({ internal, needs, version }: Extract<Status, { _tag: "Missing" }>) =>
  `Firefox ${version} lacks ${internal}, which ${needs} through allowSystemAccess needs`

const scriptsNeed = "turning scripts off"
const downloadsNeed = "canceling a download"

const navigables =
  `ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs").NavigableManager`
const userContexts =
  `ChromeUtils.importESModule("chrome://remote/content/shared/UserContextManager.sys.mjs").UserContextManager`

const downloads = `ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs").Downloads`
const downloadCore = `ChromeUtils.importESModule("resource://gre/modules/DownloadCore.sys.mjs").Download`

/**
 * Returns, as JSON, the first internal missing for scripts and the first for downloads, an empty string for each
 * that has all it needs.
 */
const checkScript = `(() => {
  const missing = (name, test) => { try { return test() ? "" : name } catch { return name } }
  return JSON.stringify([
    missing("NavigableManager.getBrowsingContextById", () => typeof ${navigables}.getBrowsingContextById === "function")
      || missing("UserContextManager.getInternalIdById", () => typeof ${userContexts}.getInternalIdById === "function")
      || missing("BrowsingContext.allowJavascript", () => "allowJavascript" in BrowsingContext.prototype)
      || missing("Services.obs.addObserver", () => typeof Services.obs.addObserver === "function"),
    missing("Downloads.sys.mjs", () => typeof ${downloads}.getList === "function")
      || missing("Download.prototype.finalize", () => typeof ${downloadCore}.prototype.finalize === "function")
      || missing("BrowsingContext.get", () => typeof BrowsingContext.get === "function")
      || missing("NavigableManager.getIdForBrowsingContext", () => typeof ${navigables}.getIdForBrowsingContext === "function")
      || missing("PathUtils.parent", () => typeof PathUtils.parent === "function")
  ])
})()`

/**
 * Finds the chrome context and checks the internals of each use; a failure to reach the chrome context, or to run
 * script there, is reported as missing for both.
 */
export const check = (state: State, version: string): Effect.Effect<Access> => {
  const both = (internal: string): Access => ({
    scripts: { _tag: "Missing", internal, version, needs: scriptsNeed },
    downloads: { _tag: "Missing", internal, version, needs: downloadsNeed }
  })
  return Effect.gen(function*() {
    const { contexts } = yield* state.send(BrowsingContext.getTree({ "moz:scope": "chrome", maxDepth: 0 }))
    const chrome = contexts.find((context) => context.url.startsWith("chrome://browser/"))
    if (chrome === undefined) return both("the browser window's chrome context")
    const result = yield* state.send(
      Script.evaluate({ expression: checkScript, target: { context: chrome.context }, awaitPromise: false })
    )
    const answer = result.type === "success" && result.result.type === "string"
      ? parsePair(result.result.value)
      : undefined
    if (answer === undefined) return both("script in the chrome context")
    const status = (internal: string, needs: string): Status =>
      internal === "" ? { _tag: "Present", chrome: chrome.context } : { _tag: "Missing", internal, version, needs }
    return { scripts: status(answer[0], scriptsNeed), downloads: status(answer[1], downloadsNeed) }
  }).pipe(Effect.catch(() => Effect.succeed(both("the browser window's chrome context"))))
}

const parsePair = (text: string): readonly [string, string] | undefined => {
  try {
    const value: unknown = JSON.parse(text)
    if (!Array.isArray(value)) return undefined
    const [scripts, downloads] = value as ReadonlyArray<unknown>
    return value.length === 2 && typeof scripts === "string" && typeof downloads === "string"
      ? [scripts, downloads]
      : undefined
  } catch {
    return undefined
  }
}

/** The download to cancel, as BiDi's `downloadWillBegin` reported it and where Strider told Firefox to put it. */
export interface DownloadMatch {
  readonly context: string
  readonly url: string
  readonly timestamp: number
  readonly folder: string
}

/**
 * Discards a download in progress through Firefox's download list: `"canceled"` once it is, `"ended"` when it had
 * already completed, which leaves its file alone, and otherwise how many downloads matched, when that isn't
 * exactly one, so nothing is canceled. A download matches by the BiDi id of its tab, its URL, a target path directly
 * in the folder Strider set, and its start time, which Firefox reports to BiDi as the event's timestamp.
 * `Download.finalize(true)` removes its partial data, so Firefox reports it stopped and BiDi sends `downloadEnd`
 * with `canceled`; `Download.cancel()` would keep the partial data as a paused download, which BiDi never ends.
 */
export const cancelDownload = (state: State, chrome: BrowsingContext.BrowsingContext, match: DownloadMatch) =>
  state.send(Script.evaluate({
    expression: `(async () => {
  const navigables = ${navigables}
  const list = await ${downloads}.getList(${downloads}.ALL)
  const matches = (await list.getAll()).filter((download) => {
    const bc = BrowsingContext.get(download.source.browsingContextId)
    return bc != null && navigables.getIdForBrowsingContext(bc) === ${JSON.stringify(match.context)}
      && download.source.url === ${JSON.stringify(match.url)}
      && PathUtils.parent(download.target.path) === ${JSON.stringify(match.folder)}
      && download.startTime.getTime() === ${match.timestamp}
  })
  if (matches.length !== 1) return String(matches.length)
  if (matches[0].succeeded) return "ended"
  await matches[0].finalize(true)
  return "canceled"
})()`,
    target: { context: chrome },
    awaitPromise: true
  }))

/** What a privileged script answered, for a defect that names it. */
const answered = (result: Script.EvaluateResult) =>
  result.type === "exception"
    ? `threw ${result.exceptionDetails.text}`
    : result.result.type === "string"
    ? `failed: ${result.result.value}`
    : `answered ${result.result.type}`

/**
 * Runs a privileged script about the switch: the boolean it returns, `undefined` when it returns `null` to say the
 * tab is gone, and a defect naming the switch and `target` for an exception or any other answer.
 */
const run = (state: State, chrome: BrowsingContext.BrowsingContext, expression: string, target: string) =>
  state.send(Script.evaluate({ expression, target: { context: chrome }, awaitPromise: false })).pipe(
    Effect.flatMap((result) =>
      result.type === "success" && result.result.type === "boolean"
        ? Effect.succeed<boolean | undefined>(result.result.value)
        : result.type === "success" && result.result.type === "null"
        ? Effect.succeed<boolean | undefined>(undefined)
        : Effect.die(new Error(`Firefox's BrowsingContext.allowJavascript on ${target} ${answered(result)}`))
    )
  )

/** Sets a tab's switch and returns the value read back, `undefined` when the tab wasn't found. */
export const setTab = (state: State, chrome: BrowsingContext.BrowsingContext, context: string, enabled: boolean) =>
  run(
    state,
    chrome,
    `(() => {
  const bc = ${navigables}.getBrowsingContextById(${JSON.stringify(context)})
  if (!bc) return null
  bc.allowJavascript = ${enabled}
  return bc.allowJavascript
})()`,
    `tab ${context}`
  )

/**
 * What the observers did, on the chrome window: for each tab one set, an empty string when the switch read back
 * `false`, or what went wrong. Keyed weakly by the tab, so a closed tab's entry goes with it; a confirmation
 * removes it.
 */
const record = `(window.__striderScriptsOffRecord ??= new WeakMap())`

/**
 * Adds an observer that turns scripts off in every new top-level tab of a user context, or removes it; returns
 * whether one is in place after. The observers live on the chrome window, by the user context's BiDi id, so one
 * can be removed after Firefox has forgotten the context. Each observer reads the switch back and records the
 * outcome for `confirmTab`, since a throw inside Firefox's observer dispatch never reaches Strider.
 */
export const observe = (state: State, chrome: BrowsingContext.BrowsingContext, userContext: string, on: boolean) =>
  run(
    state,
    chrome,
    `(() => {
  const observers = window.__striderScriptsOff ??= new Map()
  const key = ${JSON.stringify(userContext)}
  const existing = observers.get(key)
  if (${on}) {
    if (existing) return true
    const internal = ${userContexts}.getInternalIdById(key)
    const outcomes = ${record}
    const observer = { observe(bc) {
      if (!bc.isContent || bc.parent || bc.originAttributes.userContextId !== internal) return
      try {
        bc.allowJavascript = false
        const read = bc.allowJavascript
        outcomes.set(bc, read === false ? "" : "the observer's write read back " + read)
      } catch (error) {
        outcomes.set(bc, "the observer threw " + error)
      }
    } }
    Services.obs.addObserver(observer, "browsing-context-attached")
    observers.set(key, observer)
    return true
  }
  if (existing) {
    Services.obs.removeObserver(existing, "browsing-context-attached")
    observers.delete(key)
  }
  return false
})()`,
    `user context ${userContext}`
  )

/**
 * Confirms a new tab's switch reads `false`, and that its observer recorded no failure, removing the tab's record:
 * `true` when it does, `undefined` when the tab is gone, and a defect naming the switch and the tab otherwise.
 */
export const confirmTab = (state: State, chrome: BrowsingContext.BrowsingContext, context: string) =>
  run(
    state,
    chrome,
    `(() => {
  const bc = ${navigables}.getBrowsingContextById(${JSON.stringify(context)})
  if (!bc) return null
  const outcomes = ${record}
  const failure = outcomes.get(bc)
  outcomes.delete(bc)
  if (failure) return failure
  return bc.allowJavascript === false ? true : "it read back " + bc.allowJavascript
})()`,
    `new tab ${context}`
  )

let locks: WeakMap<State, Semaphore.Semaphore> | undefined

/**
 * Runs `effect` alone among the writes and confirmations of the scripts switch, so a confirmation compares what it
 * reads with a setting whose write has finished, never with a declaration the registry holds but hasn't applied.
 */
export const serialized = <A, E, R>(state: State, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  locks ??= new WeakMap()
  let lock = locks.get(state)
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1)
    locks.set(state, lock)
  }
  return lock.withPermits(1)(effect)
}

/** Whether a new top-level tab opens with scripts off, its own and its user context's declarations together. */
export const scriptsOff = (state: State, page: NavigableEntry) => {
  const override = state.registry.overrides({ page: page.id, context: page.context.id }).get("JavaScriptEnabled")
  return state.systemAccess._tag === "Present" && override?._tag === "JavaScriptEnabled" && !override.enabled
}

/**
 * Confirms a new top-level tab in a user context with scripts off, which its observer turned off, before the tab
 * is published or `createPage` returns it: `PageReady` once its switch reads `false`, and otherwise
 * `PageInitializationFailed` with the defect naming the switch, which `createPage` dies with, so no page is handed
 * out running scripts, and the tab is closed, under cleanup's own bound. It runs alone among the switch's writes: a
 * failed answer is waived only when a declaration's write has since set this tab's switch on and read it back, never
 * for a declaration not yet applied. A tab gone by then is left to its removal.
 */
export const confirmNewPage = (state: State, page: NavigableEntry) => {
  let failure: unknown
  return serialized(
    state,
    (state.systemAccess._tag === "Present"
      ? confirmTab(state, state.systemAccess.chrome, page.bidi)
      : Effect.die(
        new Error(
          `Firefox's privileged channel closed before BrowsingContext.allowJavascript on ${page.bidi} was confirmed`
        )
      )).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          state.buffer.run(() => {
            if (page.removed || (Exit.isSuccess(exit) && exit.value === undefined)) return
            // A declaration that turned this tab's scripts on set the switch and read it back itself
            if (Exit.isSuccess(exit) || page.scriptsWritten === true) {
              if (Exit.isSuccess(exit) && exit.value !== undefined && page.scriptsWritten === undefined) {
                page.scriptsWritten = false
              }
              state.buffer.emit({ _tag: "PageReady", page: page.id })
              return
            }
            failure = Cause.squash(exit.cause)
            state.buffer.emit({
              _tag: "PageInitializationFailed",
              page: page.id,
              description: failure instanceof Error ? failure.message : String(failure)
            })
          })
        )
      )
  ).pipe(
    // Closed once its failure is reported, so its removal finds it never published; the failure stays the result
    Effect.andThen(Effect.suspend(() =>
      failure === undefined
        ? Effect.void
        : Cleanup.bounded(state.send(BrowsingContext.close({ context: page.bidi }))).pipe(Effect.ignore)
    )),
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (page.confirmation === undefined) return
        Deferred.doneUnsafe(
          page.confirmation,
          failure !== undefined
            ? Effect.die(failure)
            : Exit.isSuccess(exit)
            ? Effect.void
            : Effect.die(new Error(`BrowsingContext.allowJavascript on ${page.bidi} was never confirmed`))
        )
      })
    )
  )
}
