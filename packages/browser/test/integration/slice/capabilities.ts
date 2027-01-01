/**
 * What the slices expect of a backend, read from its capability table (`Browser.capabilities`) rather than its
 * name: a case runs where the backend has what it needs, and checks the refusal where it hasn't.
 */
import { assert } from "@effect/vitest"
import { Browser, type ConsoleMessage, Target } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"

/** A capability's status in the browser's table; a name the table lacks fails the test. */
export const status = Effect.fnUntraced(function*(name: string) {
  const capabilities = yield* (yield* Browser.Browser).capabilities
  const entry = capabilities.entries.find((each) => each.name === name)
  assert.isDefined(entry, `${name} is in the capability table`)
  return entry.status
})

/** Whether the browser has a capability, in full or in part. */
export const supports = (name: string) => Effect.map(status(name), (found) => found !== "unsupported")

/** Whether the browser has a capability in full. */
export const fullySupports = (name: string) => Effect.map(status(name), (found) => found === "supported")

/**
 * What each backend reads a method of the slice's console case as, where it differs, or `null` where the browser
 * reports no message for it; a backend with an entry here has `console.method` partial, and one without has it
 * supported: Chromium sends `timeLog` as a plain `log`, Firefox sends nothing for `groupEnd`, and
 * stock WebKit sends `count` as a plain message at level `debug` and `timeLog` as the same `timing` as `timeEnd`.
 */
export const consoleMethodReads: Readonly<
  Record<string, Readonly<Partial<Record<ConsoleMessage.Method, ConsoleMessage.Method | null>>>>
> = {
  Chromium: { timeLog: "log" },
  "Chromium attached": { timeLog: "log" },
  Firefox: { groupEnd: null },
  WebKit: { count: "debug", timeLog: "timeEnd" }
}

/**
 * Which same-origin iframes' loaded documents each backend runs an init script in, where it isn't all of them; a
 * backend with an entry here has `initScripts.reusedWindow` partial, and one without has it supported. A `plain`
 * iframe's window is left alone until it loads, and an `early` one's `contentWindow` is read before then.
 */
export const iframesWithOwnRun: Readonly<Record<string, ReadonlyArray<"plain" | "early">>> = {
  Chromium: ["plain"],
  "Chromium attached": ["plain"],
  Firefox: []
}

/**
 * Whether a backend reports a request the browser blocks itself before sending it, such as a script the page's
 * content security policy forbids or an HTTPS page's script over plain HTTP: Chromium reports it as failed, with the
 * block's reason, while Firefox and stock WebKit send no network event for it, only a console message.
 */
export const reportsBlockedRequests: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: false,
  WebKit: false
}

/**
 * The message each backend that opens `beforeunload` prompts and names a dialog's kind reports, which is the
 * browser's own text and not the page's: Chromium reports none, and Firefox a fixed one (launched stock WebKit answers
 * leave for every automated page, so no `beforeunload` prompt opens).
 */
export const beforeUnloadMessage: Readonly<Record<string, string>> = {
  Chromium: "",
  "Chromium attached": "",
  Firefox: "This page is asking you to confirm that you want to leave — information you’ve entered may not be saved."
}

/**
 * The name and message each backend reports for an uncaught Error whose name is `""` and whose message is
 * `unnamed`: stock WebKit renders it as the bare message, which reads the same as a thrown string, so it reads as an
 * Error whose message is that text.
 */
export const emptyErrorNameReads: Readonly<Record<"Chromium" | "Firefox" | "WebKit", readonly [string, string]>> = {
  Chromium: ["", "unnamed"],
  Firefox: ["", "unnamed"],
  WebKit: ["Error", "unnamed"]
}

/**
 * The name and message each backend reports for an uncaught `new TypeError()` whose message is `""`: stock WebKit
 * renders an error with an empty message as its bare name, indistinguishable on the wire from a thrown string
 * `"TypeError"`, so it reads as an `Error` whose message is `"TypeError"`.
 */
export const emptyErrorMessageReads: Readonly<Record<"Chromium" | "Firefox" | "WebKit", readonly [string, string]>> = {
  Chromium: ["TypeError", ""],
  Firefox: ["TypeError", ""],
  WebKit: ["Error", "TypeError"]
}

/**
 * The name each backend reports for an uncaught `ValidationError`, a subclass of `Error` that sets no `name` of its
 * own: Chromium sends only its class's name for it, without reading the page.
 */
export const inheritedErrorNameReads: Readonly<Record<"Chromium" | "Firefox" | "WebKit", string>> = {
  Chromium: "ValidationError",
  Firefox: "Error",
  WebKit: "Error"
}

/**
 * The stack of an Error made in a thenable an evaluation on a blank page returned, with its caller's frames.
 */
export const thenableRejectionStack: Readonly<Record<"Chromium" | "Firefox" | "WebKit", Option.Option<string>>> = {
  Chromium: Option.some("Error: boom\n    at late (<anonymous>:3:28)\n    at Object.then (<anonymous>:2:37)"),
  Firefox: Option.some("Error: boom\n    at late (about:blank:3:28)\n    at then (about:blank:2:37)"),
  WebKit: Option.some("Error: boom\n    at late\n    at then")
}

/**
 * What a stack writes for the URL of evaluated code that names no source URL, on a page at `url`: Firefox gives the
 * page's. Stock WebKit's frames of it have no place to write one in (`evaluationStackPositions`).
 */
export const evaluationFrameUrl: Readonly<Record<"Chromium" | "Firefox" | "WebKit", (url: string) => string>> = {
  Chromium: () => "<anonymous>",
  Firefox: (url) => url,
  WebKit: () => "<anonymous>"
}

/**
 * Whether an evaluation's thrown Error has lines and columns in its stack for the evaluated code: stock WebKit's
 * names only its functions, and gives a position only to a frame of a script with a URL.
 */
export const evaluationStackPositions: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/** Native upload metadata supplied by the pinned browsers, independently of transferred File construction. */
export const nativeFileModificationTime: Readonly<Record<string, "disk" | "creation">> = {
  Chromium: "disk",
  Firefox: "disk",
  WebKit: "creation",
  "Chromium attached": "disk"
}

/** Whether adding a response intercept can reach a request that already passed its request stage. */
export const responseRouteInFlight: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: false,
  Firefox: true,
  WebKit: true
}

/**
 * Whether the browser asks for a document's `/favicon.ico` on its own after a load that declares no icon: stock
 * WebKit's MiniBrowser doesn't.
 */
export const fetchesSiteIcon: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/**
 * Whether a request a route continues with changed headers sends the context's cookies as they are when it goes:
 * Firefox attaches none of its store's to the headers given, so it sends the ones it chose when the request paused.
 */
export const continueSendsCurrentCookies: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: false,
  WebKit: true
}

/**
 * Whether a page's second fetch of a cacheable URL, with no route in force, is answered from the HTTP cache: stock
 * WebKit's MiniBrowser sends it to the server again.
 */
export const cachesFetches: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/**
 * Whether a dedicated worker's requests bypass the HTTP cache while a route is in force: Firefox answers a worker's
 * second fetch of a cacheable URL from its cache even while the session's cache behavior is `bypass`.
 */
export const workerFetchesBypassCache: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: false,
  WebKit: true
}

/**
 * The reason a running dedicated worker ends with when its page closes itself (`window.close()`): the page's own,
 * `PageClosed { by: "script" }`, except on Chromium, which detaches the worker before anything on the wire says the
 * page is closing, so the worker ends as `RealmDestroyed`.
 */
export const workerEndsWithSelfClosedPage: Readonly<Record<"Chromium" | "Firefox" | "WebKit", Target.CloseReason>> = {
  Chromium: new Target.RealmDestroyed({}),
  Firefox: new Target.PageClosed({ by: "script" }),
  WebKit: new Target.PageClosed({ by: "script" })
}

/**
 * Whether a click with a modifier whose release closes its page completes. Stock WebKit's fails with `TargetGone`.
 */
export const completesModifiedClosingClick: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/** Whether dedicated-worker requests name the worker's realm. Firefox reports the starting document. */
export const attributesDedicatedWorkerRequests: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: false,
  WebKit: true
}

/**
 * Whether a link to a URL whose scheme the browser can't load leaves the document it is in: stock WebKit shows its
 * error page in that document's place.
 */
export const keepsDocumentOnUnloadableNavigation: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/**
 * Whether the page stays usable after a link to a `data:` URL the browser won't open in the tab: on stock WebKit the
 * next evaluation times out.
 */
export const endsBlockedDataNavigation: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/** Whether a page can send its own tab to a JSON `data:` URL: of these browsers, only Firefox opens it. */
export const opensDataPageInTab: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: false,
  Firefox: true,
  WebKit: false
}

/**
 * Whether a recording keeps the body of a document whose load the next navigation cut off: Chromium and Firefox end
 * its request as aborted with no body, and a recording on WebKit holds that navigation until the load finishes.
 */
export const keepsCutOffDocumentBody: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: false,
  Firefox: false,
  WebKit: true
}

/**
 * Whether a backend keeps the body of a stylesheet a reload serves from the browser's cache: Firefox doesn't, and
 * `network.getData` has no data for it, though a collector covers the page.
 */
export const keepsCachedResponseBody: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: false,
  WebKit: true
}

/**
 * How a backend that reports `input.fractionalPointer` as partial places a fractional pointer position: Firefox
 * rounds to the nearest whole pixel, and launched WebKit truncates the fraction.
 */
export const pointerQuantization: Readonly<Record<"Chromium" | "Firefox" | "WebKit", "exact" | "round" | "truncate">> =
  {
    Chromium: "exact",
    Firefox: "round",
    WebKit: "truncate"
  }

/**
 * What each backend reports of a response's server and TLS connection. Chromium reports all of it with every
 * response. Stock WebKit reports the certificate, without its issuer, with a response but not a redirect's, and the
 * server's address and TLS version only as a hop finishes, which a redirect's never does: the HAR has them, the
 * response doesn't. Firefox reports neither.
 */
export const responseSecurity: Readonly<
  Record<"Chromium" | "Firefox" | "WebKit", {
    readonly securityDetails: { readonly redirect: boolean; readonly final: boolean }
    readonly issuer: boolean
    readonly protocolWithResponse: boolean
    readonly addressWithResponse: boolean
    readonly addressInHar: { readonly redirect: boolean; readonly final: boolean }
  }>
> = {
  Chromium: {
    securityDetails: { redirect: true, final: true },
    issuer: true,
    protocolWithResponse: true,
    addressWithResponse: true,
    addressInHar: { redirect: true, final: true }
  },
  Firefox: {
    securityDetails: { redirect: false, final: false },
    issuer: false,
    protocolWithResponse: false,
    addressWithResponse: false,
    addressInHar: { redirect: false, final: false }
  },
  WebKit: {
    securityDetails: { redirect: false, final: true },
    issuer: false,
    protocolWithResponse: false,
    addressWithResponse: false,
    addressInHar: { redirect: false, final: true }
  }
}

/**
 * What a backend whose `requests.cause` is partial reports: Firefox reports every request's cause as `Other`, and
 * stock WebKit reports the parser's and a script's, a parser cause with no column.
 */
export const requestCausesInPart: Readonly<Record<string, "other" | "noColumn">> = {
  Firefox: "other",
  WebKit: "noColumn"
}

/**
 * Whether a backend reports a CORS preflight as a request of its own: stock WebKit sends the `OPTIONS` request but
 * reports none, so its `requests.cause` is partial.
 */
export const preflightReported: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/**
 * When a request-phase route pauses a cross-origin request's CORS preflight (`OPTIONS`): Chromium pauses `OPTIONS`
 * before the request it precedes, Firefox pauses the request first and `OPTIONS` only after the request is continued,
 * and stock WebKit never pauses the CORS preflight at either phase.
 */
export const preflightRouted: Readonly<Record<"Chromium" | "Firefox" | "WebKit", "before" | "after" | "never">> = {
  Chromium: "before",
  Firefox: "after",
  WebKit: "never"
}

/**
 * Where a frame's name in the frame tree comes from: Chromium reports the frame's `window.name` at each of its
 * navigations, starting from its element's `name`, or its `id` where it has none; stock WebKit reports the element's
 * `name`, or its `id`, and not a `window.name` set since; Firefox reports no frame's name.
 */
export const frameNameSource: Readonly<Record<"Chromium" | "Firefox" | "WebKit", "window" | "element" | "none">> = {
  Chromium: "window",
  Firefox: "none",
  WebKit: "element"
}

/**
 * Whether a cross-site iframe with an `id` and no `name` is named by its `id`: Chromium runs such a frame in a process
 * of its own, which reports only the frame's `window.name`.
 */
export const crossSiteFrameNamedById: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: false,
  Firefox: false,
  WebKit: true
}

/**
 * Whether a reload past the cache asks for a fresh copy (`cache-control: no-cache`) of what a frame of the page
 * loads: stock WebKit fetches it again without that header.
 */
export const reloadAsksFramesForFresh: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/**
 * Whether a declared viewport gives `window.screen` its size: Firefox and stock WebKit leave the screen at the real
 * window's.
 */
export const screenFollowsViewport: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: false,
  WebKit: false
}

/**
 * Whether the dialog policy answers an alert a script raises in a popup it has just opened, which shares the
 * opener's process: stock WebKit's inspector answers nothing for a process whose alert is open, so the popup is
 * never set up or paired with its Automation window, the only place its dialogs can be seen, and the alert stays
 * open while the opener's script waits on it.
 */
export const answersAlertInSameProcessPopup: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/**
 * Whether the browser answers calls into a page while a dialog is open on it, so finding the frame an iframe holds
 * still succeeds there: Chromium and stock WebKit answer none until the dialog closes.
 */
export const answersUnderDialog: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: false,
  Firefox: true,
  WebKit: false
}

/**
 * Whether an option inside a listbox select (`size` above 1) is visible, so an action can click it: stock WebKit
 * gives such an option no box of its own, so it is never visible there.
 */
export const listboxOptionsVisible: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/**
 * Whether a backend counts a response's header bytes once the response arrives, so a hop whose load then fails keeps
 * the count: Chromium has it from `Network.responseReceived` over HTTP/1.x and Firefox from its response event, while
 * stock WebKit reports its counts only in a finished load's metrics. The capability table can't say it:
 * `network.sizes.responseHeaders` is supported on all three for a load that finishes.
 */
export const countsResponseHeadersBeforeFailure: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: true,
  WebKit: false
}

/** Whether a text input can take focus for a fill inside a same-origin inert iframe. */
export const focusesInInertFrame: Readonly<Record<"Chromium" | "Firefox" | "WebKit", boolean>> = {
  Chromium: true,
  Firefox: false,
  WebKit: true
}
