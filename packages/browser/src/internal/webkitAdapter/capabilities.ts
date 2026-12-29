/**
 * Stock WebKit's capabilities, attached and launched: what its remote inspector serves, and what a launched
 * browser's Automation session adds. The documentation tools read them too.
 */
import * as Option from "effect/Option"
import * as Browser from "../../Browser.ts"
import * as Adapter from "../adapter.ts"
import { mediaCapabilities, webKitContrastLimit, webKitForcedColorsLimit } from "../mediaEmulation.ts"

const popupConsoleLimit = "a popup that closes before the inspector enables its console can lose its messages"

// ── Capabilities ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Why stock WebKit refuses HTTP authentication challenge cancellation.
 */
export const noChallenges =
  "a challenge waits on the MiniBrowser or is cancelled, and nothing over the inspector or Automation can answer it"

/**
 * Why stock WebKit refuses permission grants and resets.
 */
export const noPermissions =
  "neither stock WebKit's inspector nor its Automation protocol grants permissions, apart from a camera and microphone switch for the whole context"

/**
 * Stock WebKit's, attached: what its remote inspector serves. It has no `Input`, `Dialog`,
 * `Emulation` or `Screencast` domain, no navigate command, no worlds of its own and no `DOM.describeNode`, and no
 * events for a frame's attachment, a same-document navigation, a file chooser or a download.
 */
export const attachedCapabilities = (info: Browser.Info, video = false) => {
  const evidence = `WebKit adapter, attached, ${info.product} ${info.revision}`
  const noInput = "stock WebKit's inspector protocol has no Input domain"
  const noEmulation = "stock WebKit's inspector has no Emulation domain"
  const noDownloads = "stock WebKit's inspector reports no downloads"
  const noPdf = "WebKit has no print-to-PDF"
  const entry = (
    name: string,
    status: Browser.CapabilityEntry["status"],
    limitations: ReadonlyArray<string> = []
  ): Browser.CapabilityEntry => ({ name, status, evidence, limitations: [...limitations] })
  return new Browser.CapabilitySet({
    entries: [
      entry("network.sizes", "unsupported", ["size collection requires a newly created context"]),
      entry("network.sizes.request", "unsupported"),
      entry("browser.close", "unsupported", ["stock WebKit has no command that ends the browser"]),
      entry("network.sizes.responseHeaders", "unsupported"),
      entry("network.sizes.responseBody", "unsupported"),
      entry("network.sizes.encoded", "unsupported"),
      entry("network.sizes.decoded", "unsupported"),
      entry("network.bodyChunks", "unsupported", ["a streamed body is read whole once it has loaded"]),
      entry("network.timing.redirect", "unsupported", [
        "the stock WebKit inspector omits timing on redirect responses, so all redirect-hop timing fields are None"
      ]),
      entry("network.timing", "unsupported", ["timing collection requires a newly created context"]),
      entry("input.topLevelDesignMode", "unsupported", [noInput]),
      entry("input.frameBoundaries", "unsupported", [noInput]),
      entry("webSocketRouting", "partial", [
        "explicit script consent, and bestEffort timing for a context's routes; admission ceilings; main-world WebSocket only"
      ]),
      entry("userContexts", "unsupported", [
        "stock WebKit's inspector makes no contexts or pages: the browser's own are observed"
      ]),
      entry("acceptInsecureCerts", "unsupported", ["an attached process cannot be reconfigured"]),
      entry("userContexts.proxy", "unsupported", ["an attached process cannot be reconfigured"]),
      entry("clientCertificates", "unsupported", ["stock WebKit takes a proxy only at launch"]),
      entry("userContexts.proxy.credentials", "unsupported", ["stock WebKit does not support proxy credentials"]),
      entry("userContexts.proxy.socks4", "unsupported", ["an attached process cannot be reconfigured"]),
      entry("userContexts.proxy.https", "unsupported", ["the TLS connection to the proxy can't be verified"]),
      entry("userContexts.proxy.socksCredentials", "unsupported", [
        "proxy credentials would enter the process environment"
      ]),
      entry("userContexts.proxy.bypassSuffix", "unsupported", [
        "the proxy resolver matches a domain with its subdomains, never its subdomains alone"
      ]),
      entry("boundingBox.frameTransforms", "supported"),
      entry("hitTest.shadowHostBoxes", "supported"),
      entry("isolatedWorlds", "unsupported", [
        "neither stock WebKit's inspector nor its automation commands offer a world besides the page's, so " +
        "Strider's engine runs in the page's own, and a caller's function runs there only through a main-world " +
        "call it chooses, such as `evaluateInMainWorld` or `evaluateHandleInMainWorld`"
      ]),
      entry("pauseOnStart.frames", "supported", ["frames run in their page's process, which is paused"]),
      entry("pauseOnStart.workers", "supported"),
      entry("network.serviceWorkers", "unsupported", [
        "service and shared workers aren't attached",
        "a service worker's script download is reported in its context alone, with no frame"
      ]),
      entry("pauseOnStart.popups", "unsupported", [
        "a page the browser opens is found by reading the inspector's list",
        popupConsoleLimit
      ]),
      entry("initScripts.workers", "supported", ["dedicated workers started after the script was declared"]),
      entry("initScripts.reusedWindow", "supported"),
      entry("input.native", "unsupported", [noInput]),
      entry("input.keyboardLayout", "unsupported", [noInput]),
      entry("input.mediaKeys", "unsupported", [noInput]),
      entry("input.modifierSides", "unsupported", [noInput]),
      entry("input.insertText", "unsupported", [noInput]),
      entry("input.pointerModifiers", "unsupported", [noInput]),
      entry("input.fractionalPointer", "unsupported", [noInput]),
      entry("input.sideButtons", "unsupported", [noInput]),
      entry("input.dragAndDrop", "unsupported", [noInput]),
      entry("upload.folders", "unsupported", [
        "Automation's file input takes files only: a folder would be set as one empty, unnamed file"
      ]),
      entry("input.touch", "unsupported", [noInput]),
      // An intercept never sees the requests of a page a service worker controls, even those the worker passes to
      // the network
      entry("interception.request", "partial", ["a page a service worker controls sends its requests past it"]),
      entry("interception.response", "partial", ["a page a service worker controls sends its requests past it"]),
      entry("interception.auth", "unsupported", ["WebKit answers challenges from credentials set in advance"]),
      entry("network.challenges", "unsupported", [noChallenges]),
      entry("interception.responseBody", "unsupported", [
        "WebKit's Network.getResponseBody has no content for a response paused there"
      ]),
      entry("interception.responseFulfill", "supported"),
      entry("interception.fulfillCharset", "partial", [
        "a fulfilled response's text decodes in the page's default encoding unless the body declares its own, as " +
        "with <meta charset>: WebKit's interception takes a MIME type with no parameters and ignores the charset in " +
        "Content-Type"
      ]),
      entry("interception.fulfillSetCookie", "unsupported", [
        "WebKit exposes fulfilled Set-Cookie headers in response events and skips the cookie store, including during HAR replay",
        "set cookies explicitly with page.context.cookies.set"
      ]),
      entry("interception.responseHeaders", "unsupported", [
        "WebKit's Network.getResponseBody has no content for a response paused there, so it can't send it on with " +
        "new headers"
      ]),
      entry("interception.continueUrl", "supported"),
      entry("interception.abortReason", "unsupported", ["WebKit reports every reason as \"Blocked by Web Inspector\""]),
      entry("interception.redirects", "partial", [
        "only a redirect's first hop pauses, so a continue's header change reaches only that hop",
        "stock WebKit doesn't follow a redirect a route fulfills, so it never requests the Location target. " +
        "A document navigation can fail with \"Frame load interrupted\", and a redirected script's target doesn't load"
      ]),
      entry("bodies", "supported"),
      entry("console", "supported", [
        "a message names no frame (`console.frame`); one with only primitive arguments is attributed to the main " +
        "frame's realm"
      ]),
      entry("console.arguments", "supported", [
        "a page's message has no arguments if it closes before the inspector reports its realm"
      ]),
      entry("console.scriptIds", "supported"),
      entry("requests.cause", "partial", [
        "a `Parser` cause has no column, and no request's cause is `Preflight`, since WebKit reports neither"
      ]),
      entry("console.frame", "unsupported", [
        "a message's frame is always none, since WebKit names no frame or execution context for a console message"
      ]),
      entry("console.source", "partial", [
        "the browser's \"Fetch API cannot load … due to access control checks\" arrives as an uncaught exception, " +
        "with no source: WebKit sends it on its `javascript` channel at level `error`, which Strider reads as an " +
        "uncaught exception"
      ]),
      entry("console.method", "partial", [
        "`console.timeLog` reads as `timeEnd`, since WebKit sends both as one `timing` message",
        "`console.count` reads as `debug`, since WebKit sends it as a plain message at level `debug`",
        "`console.countReset` of a counter that doesn't exist reads as `warn`, since WebKit sends it as a warning",
        "`console.countReset` of a counter that exists writes no message, since WebKit sends none for it"
      ]),
      entry("prompts", "unsupported", [
        "stock WebKit's inspector has no Dialog domain: a dialog blocks the page unreported"
      ]),
      entry("prompts.kind", "unsupported", ["stock WebKit's inspector has no Dialog domain"]),
      entry("popups.opener", "unsupported", [
        "stock WebKit names no page's opener: a page another opens is reported as the browser's"
      ]),
      entry("close.runBeforeUnload", "unsupported", ["stock WebKit's inspector closes no pages"]),
      entry("navigation.referrer", "unsupported", [
        "stock WebKit navigates by script, with the document's own referrer"
      ]),
      entry("navigation.referrerPolicy", "unsupported", [
        "stock WebKit navigates by script, under the document's own policy"
      ]),
      entry("navigation.traverse", "unsupported", [
        "stock WebKit's inspector reports going back or forward under the old document's URL"
      ]),
      entry("navigation.sameDocument", "unsupported", [
        "stock WebKit's inspector reports no same-document navigation"
      ]),
      entry("frames.contentFrame", "unsupported", ["stock WebKit's inspector can't say which frame an iframe holds"]),
      entry("frames.readiness", "partial", [
        "a frame's load is reported for the page's main frame only"
      ]),
      entry("fileChooser", "unsupported", ["stock WebKit's inspector reports no file chooser"]),
      entry("fileChooser.detachedInput", "unsupported", ["stock WebKit's inspector reports no file chooser"]),
      entry("upload.otherWindowInput", "supported", ["files given by path are transferred through the page"]),
      entry("upload.replacedNode", "unsupported", [
        "attached, no DOM constructors are kept as a document starts, so the page-side transfer reads the page's global Node, and fails once the page replaces or removes it"
      ]),
      entry("downloads", "unsupported", [`${noDownloads}: a navigation that becomes one ends as BecameDownload`]),
      entry("downloads.progress", "unsupported", [noDownloads]),
      entry("downloads.cancel", "unsupported", [noDownloads]),
      entry("screenshot", "supported"),
      entry("screenshot.format", "supported", [
        "stock WebKit's snapshotRect writes PNG, which WebKit's own encoder re-encodes as JPEG or WebP in the page; a build whose encoder lacks the type refuses it"
      ]),
      entry("screenshot.crossSiteFrames", "supported"),
      entry("screenshot.cssScale", "unsupported", ["stock WebKit's snapshotRect captures device pixels, as PNG"]),
      entry("screenshot.clipScale", "unsupported", ["stock WebKit's snapshotRect captures a clip at its size"]),
      entry("screenshot.omitBackground", "unsupported", ["stock WebKit's inspector has no background override"]),
      entry("pdf", "unsupported", [noPdf]),
      entry("pdf.headerFooter", "unsupported", [noPdf]),
      entry("pdf.preferCssPageSize", "unsupported", [noPdf]),
      entry("pdf.tagged", "unsupported", [noPdf]),
      entry("pdf.outline", "unsupported", [noPdf]),
      entry("evaluation.userActivation", "supported"),
      entry("webSocketFrames", "supported"),
      entry("networkConnections", "partial", ["no EventSource connections: WebKit reports only their request"]),
      entry("networkConnections.eventSource", "unsupported", ["WebKit reports an EventSource as a request"]),
      entry("networkConnections.script", "partial", Adapter.scriptConnectionLimitations),
      entry("network.servedBy", "supported", [
        "a script or stylesheet reused from the memory cache within one document produces no request"
      ]),
      entry("network.responseBody.terminalRedirect", "supported"),
      entry("network.responseBody.textBytes", "unsupported", [
        "stock WebKit sends a textual response's body as text decoded in its encoding, with invalid bytes replaced and a byte-order mark dropped"
      ]),
      entry("network.requestBody.redirects", "supported", []),
      entry("network.requestBody.absence", "unsupported", [
        "empty or missing native text cannot establish absence or completeness"
      ]),
      entry("network.requestBody.empty", "unsupported", [
        "empty native reports can omit Blob or File payloads and are refused"
      ]),
      entry("network.requestBody.multipart", "unsupported", [
        "multipart file completeness cannot be established from the native report"
      ]),
      entry("network.requestBody.bytes", "unsupported", ["stock WebKit exposes decoded text, not original bytes"]),
      entry("network.requestBody.text", "partial", [
        "nonempty protocol-reported text only; empty, missing, and multipart reports cannot establish completeness and are refused"
      ]),
      entry("network.failure", "supported"),
      entry("network.headersSent", "partial", [
        "with the Cookie header only for a request a route continued that finishes, whose headers come from its load's metrics; other requests, and a routed request that redirects or fails, leave it out",
        "a request a route paused that redirects or fails gives the headers its continue sent, without what the network adds, such as Content-Length and Host"
      ]),
      entry("workers.shared", "unsupported", [
        "WebKit's inspector lists no shared worker, as a target or as a page's worker"
      ]),
      entry("workers.service", "unsupported", [
        "WebKit's inspector lists no service worker, as a target or as a page's worker"
      ]),
      entry("workers.evaluate", "supported"),
      entry("exceptions.kind", "supported"),
      entry("exceptions.location", "supported"),
      entry("exceptions.thrownValue", "unsupported", [
        "WebKit sends an uncaught exception's text and frames but not the thrown value, so a thrown value that isn't " +
        "an Error, such as a string, has a stack written from its frames"
      ]),
      entry("cookies", "partial", [
        "a context's list is the cookies its pages' documents and resources are sent"
      ]),
      entry("cookies.partitioned", "unsupported", ["WebKit doesn't report partitioned cookies"]),
      entry("cookies.partitioned.reported", "unsupported", ["WebKit doesn't report partitioned cookies"]),
      entry("cookies.partitioned.crossSiteAncestor", "unsupported", ["WebKit doesn't report partitioned cookies"]),
      entry("cookies.nameless", "unsupported", [
        "WebKit's Storage inspector rejects empty names when setting cookies and treats them as wildcards when deleting"
      ]),
      entry("storageState.opfs", "unsupported", [
        "WebKitGTK disables StorageAPI and FileSystem by default (so navigator.storage is absent), and MiniBrowser's ephemeral automation session rejects navigator.storage.getDirectory(); Strider refuses OPFS restores on stock WebKit even when attached to a persistent session with StorageAPI and FileSystem enabled"
      ]),
      entry("storageState.closedFileHistory", "unsupported", [
        "file storage and file-top child partitions survive page closure; replacement refuses for the context lifetime"
      ]),
      entry("storageState.closedOpaqueHistory", "unsupported", [
        "opaque partition reachability across surviving descendants and workers is not established; replacement conservatively refuses for the context lifetime"
      ]),
      entry("storageState.partitioned", "supported", [
        "stock WebKit keys a frame's storage by its top-level origin, port included: a state saved without one is restored at its site's default port"
      ]),
      entry("storageState.partitioned.crossSiteAncestor", "unsupported", [
        "stock WebKit keys a frame on its top-level site as first-party, whatever the frames above it"
      ]),
      entry("permissions", "unsupported", [noPermissions]),
      entry("permissions.anyOrigin", "unsupported", [noPermissions]),
      entry("permissions.localNetwork", "unsupported", [noPermissions]),
      ...[
        "emulation.viewport",
        "emulation.viewport.mobile",
        "emulation.viewport.deviceScaleFactor",
        "emulation.userAgent",
        "emulation.userAgent.sharedWorkers",
        "emulation.userAgent.dedicatedWorkerRequests",
        "emulation.locale",
        "emulation.timezone",
        "emulation.geolocation",
        "emulation.geolocation.unavailable",
        "emulation.media",
        ...mediaCapabilities,
        "emulation.network.offline",
        "emulation.network.throttling",
        "emulation.cpuSlowdown",
        "emulation.javaScript",
        "emulation.javaScript.disabled",
        "emulation.extraHTTPHeaders",
        "emulation.touch",
        "emulation.clientHints",
        "emulation.focus",
        "emulation.serviceWorkers",
        "emulation.serviceWorkers.existing"
      ].map((name) => entry(name, "unsupported", [noEmulation])),
      entry("bypassCSP", "unsupported", ["stock WebKit's inspector can't set a page's Content Security Policy aside"]),
      entry("snapshot.clickListeners", "unsupported", ["WebKit can't list event listeners"]),
      entry("capability.virtualAuthenticator", "unsupported", [
        "Stock WebKit Automation refuses credential management; inspector has no WebAuthn domain"
      ]),
      entry("capability.axTree", "unsupported", ["WebKit reads accessibility one node at a time"]),
      entry("capability.overlay", "supported", [
        "drawn in the page, so screenshots show it too; polled video can miss one shown for less than its interval"
      ]),
      entry("capability.screencast", "unsupported", ["stock WebKit's inspector has no Screencast domain"]),
      entry(
        "capability.video",
        video ? "supported" : "unsupported",
        video
          ? ["Explicit PNG polling; variable-rate output can miss states between captures"]
          : ["Stock WebKit video requires video polling options and a VideoWriter service"]
      )
    ]
  })
}

/** The capability an override is applied under, and refused under where it's unsupported. */
export const overrideCapability = (override: Adapter.Override): string | undefined => {
  switch (override._tag) {
    case "Viewport":
      return override.mobile
        ? "emulation.viewport.mobile"
        : override.deviceScaleFactor !== 1
        ? "emulation.viewport.deviceScaleFactor"
        : "emulation.viewport"
    case "UserAgent":
      return "emulation.userAgent"
    case "Locale":
      return "emulation.locale"
    case "TimeZone":
      return "emulation.timezone"
    case "Geolocation":
      return Option.isNone(override.position) ? "emulation.geolocation.unavailable" : "emulation.geolocation"
    case "Media":
      return "emulation.media"
    case "Offline":
      return "emulation.network.offline"
    case "NetworkConditions":
      return "emulation.network.throttling"
    case "CpuThrottling":
      return "emulation.cpuSlowdown"
    case "JavaScriptEnabled":
      return override.enabled ? "emulation.javaScript" : "emulation.javaScript.disabled"
    case "ExtraHeaders":
      return "emulation.extraHTTPHeaders"
    case "Touch":
      return "emulation.touch"
    case "FocusEmulation":
      return "emulation.focus"
    case "BypassCsp":
      return "bypassCSP"
    case "ServiceWorkersBypassed":
      return "emulation.serviceWorkers"
    default:
      return undefined
  }
}

/**
 * Stock WebKit launched in automation mode: the attached table, with what its Automation
 * session drives: contexts as browser processes, pages, trusted input, dialogs whose kind it doesn't say, the
 * window's size as the viewport, and file inputs. History traversal stays unsupported (`navigation.traverse`).
 */
export const launchedCapabilities = (info: Browser.Info, video = false) => {
  const evidence = `WebKit adapter, launched, ${info.product} ${info.revision}`
  const differ: Readonly<Record<string, readonly [Browser.CapabilityEntry["status"], ReadonlyArray<string>]>> = {
    "network.sizes": ["partial", ["context opt-in; native metrics only; cache and redirect totals unavailable"]],
    "network.sizes.request": ["supported", []],
    "network.sizes.responseHeaders": ["supported", []],
    "network.sizes.responseBody": ["partial", [
      "unavailable for a content-coded body sent chunked or over HTTP/2 or HTTP/3: stock WebKit counts it only with its framing"
    ]],
    "network.sizes.encoded": ["unsupported", ["received body bytes include transfer framing"]],
    "network.sizes.decoded": ["supported", []],
    "network.timing": ["partial", [
      "context-creation opt-in with ambiguous zero phases and TLS timing unavailable"
    ]],
    acceptInsecureCerts: ["supported", ["native capability in the context-owned process"]],
    userContexts: ["supported", ["each context is a browser process of its own"]],
    "userContexts.proxy": ["supported", [
      "isolated process environment; http, socks5 and socks4 endpoints; loopback and link-local go through the proxy"
    ]],
    "userContexts.proxy.socks4": ["supported", ["names are resolved at the proxy (SOCKS4a)"]],
    "pauseOnStart.popups": ["unsupported", [
      "the inspector discovers popups without pausing them; context headers, routes, and init scripts reach the initial URL load on a best-effort basis",
      "the synchronous initial about:blank document can start before a context's init scripts are installed",
      popupConsoleLimit
    ]],
    "input.topLevelDesignMode": ["supported", []],
    "input.frameBoundaries": ["supported", []],
    "input.native": ["supported", ["Automation's simulated input, which the page trusts"]],
    "input.insertText": ["supported", [
      "Automation inserts text only by key, so Strider inserts it with the page's editing command, which fires a trusted beforeinput and input and no key events"
    ]],
    "input.keyboardLayout": ["unsupported", [
      "Automation types characters and named keys, not a layout's physical keys"
    ]],
    "input.mediaKeys": ["unsupported", ["Automation has no keys for the audio and media keys"]],
    "input.modifierSides": ["unsupported", [
      "WebKit sends the page no event for a modifier's second side while its first is held"
    ]],
    "input.pointerModifiers": ["supported", []],
    "input.fractionalPointer": ["partial", [
      "Strider sends the exact point, but WebKit delivers pointer events at whole pixels, truncating the fraction"
    ]],
    "input.sideButtons": ["unsupported", [
      "WebKitGTK's Automation delivers the back and forward buttons as the middle button"
    ]],
    "input.dragAndDrop": ["unsupported", [
      "WebKitGTK hands a started drag to GTK's drag and drop, which Automation's synthesized mouse doesn't drive"
    ]],
    "input.touch": ["unsupported", ["WebKitGTK builds its Automation without touch"]],
    // `WebPageProxy::runBeforeUnloadConfirmPanel` allows every automated page to unload on navigation, reload, or
    // close, as WebDriver dismisses beforeunload prompts implicitly; this limits `prompts` and makes
    // `close.runBeforeUnload` unsupported.
    prompts: ["partial", [
      "a dialog's kind and default text aren't reported",
      "stock WebKit answers leave for every automated page, so beforeunload prompts never open on navigation, reload, or close"
    ]],
    "prompts.kind": ["unsupported", [
      "every dialog that opens is Unknown: stock WebKit's Automation says an alert, confirm, or prompt is open, not which kind"
    ]],
    "close.runBeforeUnload": ["unsupported", [
      "stock WebKit answers leave for every automated page, so the beforeunload prompt never opens"
    ]],
    "navigation.referrer": ["unsupported", ["stock WebKit's Automation navigates with no referrer of the caller's"]],
    "navigation.referrerPolicy": ["unsupported", [
      "stock WebKit's Automation navigates with no policy of the caller's"
    ]],
    fileChooser: ["partial", [
      "the input gets a cancel event as the chooser opens, before any decision, and chosen files arrive after it",
      "the input isn't reported for one inside a closed shadow root unless a script opens it with click or showPicker, and files for its chooser are refused"
    ]],
    "upload.otherWindowInput": ["unsupported", [
      "files given by path can't be set on an input that keeps another window's prototypes, such as one created in an iframe's document and adopted: stock WebKit's Automation makes no node handle for it; an input adopted from a document of the same window, and files given as bytes, work"
    ]],
    "upload.replacedNode": ["unsupported", [
      "files given by path are refused for an input that isn't an instanceof the page's current global Node, as every input is while a page's replacement doesn't recognize elements or Node is removed: stock WebKit's Automation makes a node handle only for an instance of the page's current Node; files given as bytes work"
    ]],
    "fileChooser.detachedInput": ["unsupported", [
      "files given by path can't be set on an input that isn't in the document: stock WebKit's Automation makes no node handle for a disconnected element"
    ]],
    "emulation.viewport": ["partial", [
      "the window is sized to it; no mobile viewport, and a device scale factor only as the context was created with",
      "Strider sizes popups as it discovers them; an opener can read 0 by 0 synchronously after window.open on WebKitGTK before the window is realized"
    ]],
    "emulation.viewport.mobile": ["unsupported", ["stock WebKit has no setting for a mobile viewport"]],
    "emulation.touch": ["unsupported", ["stock WebKit has no setting for touch"]],
    "emulation.clientHints": ["unsupported", ["stock WebKit doesn't implement user-agent client hints"]],
    "emulation.viewport.deviceScaleFactor": ["partial", [
      "a whole number, set as the context is created: each context's MiniBrowser takes its scale at launch",
      "a declaration of another scale is refused where it would take effect; removing a viewport can't be refused, so a broader one at another scale can come back into force while the context keeps its launch scale"
    ]],
    "emulation.javaScript": ["supported", []],
    "emulation.javaScript.disabled": ["unsupported", [
      "with scripts off, stock WebKit gives the page no script context, so Strider can't read or act on it"
    ]],
    "emulation.media": ["partial", [webKitForcedColorsLimit, webKitContrastLimit]],
    "emulation.media.type": ["supported", []],
    "emulation.media.colorScheme": ["supported", []],
    "emulation.media.reducedMotion": ["supported", []],
    "emulation.media.forcedColors": ["unsupported", [webKitForcedColorsLimit]],
    "emulation.media.contrast": ["partial", [webKitContrastLimit]],
    "emulation.extraHTTPHeaders": ["supported", []],
    "emulation.serviceWorkers": ["unsupported", [
      "a popup's synchronous initial about:blank document can register a worker before context init scripts can run"
    ]],
    "emulation.serviceWorkers.existing": ["unsupported", [
      "stock WebKit can't send requests past a worker already registered"
    ]],
    "emulation.focus": ["supported", [
      "each page is given the system's focus, which every page keeps only on a display with no window manager, such as Xvfb"
    ]],
    "emulation.timezone": ["unsupported", ["taken at launch, before a context's options reach it"]],
    "emulation.locale": ["unsupported", [
      "the MiniBrowser takes its language from nothing it's given"
    ]],
    "cookies": ["partial", [
      "a context's list is the cookies its open pages' documents and resources are sent, and a host's cookie is set as its domain's"
    ]],
    "frames.contentFrame": ["partial", [
      "found through Automation, by its document",
      "an embed that shows another site's document, and an object or embed in a shadow root, is refused: stock WebKit names no frame for it, so keyboard.insertText goes to the child frame that says it has the focus",
      "no element is named inside a closed shadow root, so where the focus may be in a frame in one, keyboard.insertText goes to the child frame that says it has the focus, and is refused where none does, unless the element holding the root takes text or is the body",
      "an iframe that keeps another window's prototypes, such as one created in an iframe's document and adopted, is refused: stock WebKit's Automation makes no node handle for it",
      "an iframe that isn't an instanceof the page's current global Node is refused, as every iframe is while a page's replacement doesn't recognize elements or Node is removed: Automation makes a node handle only for an instance of the page's current Node"
    ]]
  }
  const base = attachedCapabilities(info, video).entries
  const entries = base.map((entry) => {
    const different = differ[entry.name]
    return different === undefined
      ? { ...entry, evidence }
      : { ...entry, evidence, status: different[0], limitations: [...different[1]] }
  })
  for (const [name, [status, limitations]] of Object.entries(differ)) {
    if (!entries.some((entry) => entry.name === name)) {
      entries.push({ name, status, evidence, limitations: [...limitations] })
    }
  }
  return new Browser.CapabilitySet({ entries })
}
