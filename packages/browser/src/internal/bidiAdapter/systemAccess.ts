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
import * as Effect from "effect/Effect"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type { State } from "./state.ts"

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

const run = (state: State, chrome: BrowsingContext.BrowsingContext, expression: string) =>
  state.send(Script.evaluate({ expression, target: { context: chrome }, awaitPromise: false })).pipe(
    Effect.map((result) =>
      result.type === "success" && result.result.type === "boolean" ? result.result.value : undefined
    )
  )

/** Sets a tab's switch and returns the value read back, `undefined` when the tab wasn't found. */
export const setTab = (state: State, chrome: BrowsingContext.BrowsingContext, context: string, enabled: boolean) =>
  run(
    state,
    chrome,
    `(() => {
  const bc = ${navigables}.getBrowsingContextById(${JSON.stringify(context)})
  if (!bc) return undefined
  bc.allowJavascript = ${enabled}
  return bc.allowJavascript
})()`
  )

/**
 * Adds an observer that turns scripts off in every new top-level tab of a user context, or removes it; returns
 * whether one is in place after. The observers live on the chrome window, by the user context's BiDi id, so one
 * can be removed after Firefox has forgotten the context.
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
    const observer = { observe(bc) {
      if (bc.isContent && !bc.parent && bc.originAttributes.userContextId === internal) bc.allowJavascript = false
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
})()`
  )
