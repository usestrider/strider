/**
 * Firefox's privileged channel, kept to one setting: whether a tab runs scripts.
 *
 * WebDriver BiDi has no command Firefox implements to turn scripts off (`emulation.setScriptingEnabled`), so a
 * launch that names `allowSystemAccess` starts Firefox with `--remote-allow-system-access`, and this module runs a
 * few fixed scripts in the browser window's chrome context: one that checks the internals they rely on are there,
 * one that sets a tab's `BrowsingContext.allowJavascript` and reads it back, and one that adds or removes an
 * observer that sets it on every new tab of a user context before its first document. Nothing else runs there.
 *
 * @internal
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type { NavigableEntry, State } from "./state.ts"

/** What the connection found: no channel, the channel with what it needs, or the channel missing an internal. */
export type Status =
  | { readonly _tag: "NotAllowed" }
  | { readonly _tag: "Present"; readonly chrome: BrowsingContext.BrowsingContext }
  | { readonly _tag: "Missing"; readonly internal: string; readonly version: string }

export const notAllowed: Status = { _tag: "NotAllowed" }

/** The hint a refusal gives: why the switch isn't there. */
export const hint = (status: Status) => status._tag === "Missing" ? missingHint(status) : notAllowedHint

/** The hint a refusal gives when the launch didn't name the option. */
export const notAllowedHint =
  "Firefox doesn't implement emulation.setScriptingEnabled; launch with Firefox.LaunchOptions.allowSystemAccess to turn scripts off through Firefox's own switch"

/** The limitation a `Missing` status gives, naming the internal and the Firefox version. */
export const missingHint = ({ internal, version }: { readonly internal: string; readonly version: string }) =>
  `Firefox ${version} lacks ${internal}, which turning scripts off through allowSystemAccess needs`

const navigables =
  `ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs").NavigableManager`
const userContexts =
  `ChromeUtils.importESModule("chrome://remote/content/shared/UserContextManager.sys.mjs").UserContextManager`

/** Returns the first internal that is missing, or an empty string. */
const checkScript = `(() => {
  const missing = (name, test) => { try { return test() ? "" : name } catch { return name } }
  return missing("NavigableManager.getBrowsingContextById", () => typeof ${navigables}.getBrowsingContextById === "function")
    || missing("UserContextManager.getInternalIdById", () => typeof ${userContexts}.getInternalIdById === "function")
    || missing("BrowsingContext.allowJavascript", () => "allowJavascript" in BrowsingContext.prototype)
    || missing("Services.obs.addObserver", () => typeof Services.obs.addObserver === "function")
})()`

/** Finds the chrome context and checks the internals; a failure to reach either is reported as missing. */
export const check = (state: State, version: string): Effect.Effect<Status> =>
  Effect.gen(function*() {
    const { contexts } = yield* state.send(BrowsingContext.getTree({ "moz:scope": "chrome", maxDepth: 0 }))
    const chrome = contexts.find((context) => context.url.startsWith("chrome://browser/"))
    if (chrome === undefined) {
      return { _tag: "Missing", internal: "the browser window's chrome context", version } as const
    }
    const result = yield* state.send(
      Script.evaluate({ expression: checkScript, target: { context: chrome.context }, awaitPromise: false })
    )
    if (result.type !== "success" || result.result.type !== "string") {
      return { _tag: "Missing", internal: "script in the chrome context", version } as const
    }
    return result.result.value === ""
      ? { _tag: "Present", chrome: chrome.context } as const
      : { _tag: "Missing", internal: result.result.value, version } as const
  }).pipe(Effect.catch(() =>
    Effect.succeed<Status>({ _tag: "Missing", internal: "the browser window's chrome context", version })
  ))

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

/** Whether a new top-level tab opens in a user context with scripts off, which its observer turned off. */
export const scriptsOff = (state: State, page: NavigableEntry) => {
  const override = state.registry.overrides({ context: page.context.id }).get("JavaScriptEnabled")
  return state.systemAccess._tag === "Present" && override?._tag === "JavaScriptEnabled" && !override.enabled
}

/**
 * Reports a new top-level tab in a user context with scripts off ready once its switch is confirmed off, or fails
 * it with the defect naming the switch, so no page is handed out running scripts. The answer is judged by what the
 * context wants when it arrives: a context that has turned scripts back on meanwhile has its page ready. A tab gone
 * by then is left to its removal.
 */
export const confirmNewPage = (state: State, page: NavigableEntry) =>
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
          // A declaration that turned scripts back on while this was pending set the tab and read it back itself
          if (Exit.isSuccess(exit) || !scriptsOff(state, page)) {
            state.buffer.emit({ _tag: "PageReady", page: page.id })
            return
          }
          const error = Cause.squash(exit.cause)
          state.buffer.emit({
            _tag: "PageInitializationFailed",
            page: page.id,
            description: error instanceof Error ? error.message : String(error)
          })
        })
      )
    )
