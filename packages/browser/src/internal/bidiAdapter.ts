/**
 * The WebDriver BiDi backend adapter (PROTOCOL.md, Backend adapters), for Firefox and any BiDi
 * endpoint. It keeps the tables from BiDi's ids to L1's, folds BiDi's events into facts, and carries out L1's
 * operations.
 *
 * It is built on the adapter kit (`adapterKit.ts`): its state is one object (`bidiAdapter/state.ts`), and each part
 * of it a module that takes the state: the navigable tree (`tree.ts`), navigations (`navigation.ts`), realms and
 * evaluation (`evaluation.ts`), the network and its bodies (`network.ts`), obligations (`obligations.ts`), input
 * (`input.ts`), declarations (`declare.ts`), contexts, pages and downloads (`contexts.ts`), cookies and
 * permissions (`storage.ts`), and captures (`capture.ts`). This module connects them.
 *
 * - **One session.** Every event arrives on the connection's one session; the fold routes it by the context
 *   in its parameters.
 * - **No pause.** BiDi scopes declarations natively, by context or user context, so a new context needs no
 *   pause: preload scripts and overrides registered for its user context apply before its scripts run.
 * - **Realms come before commits.** Firefox creates a new document's realm before `navigationCommitted`, after
 *   or before destroying the old one. A replacement main realm and its sandboxes are held for the next
 *   commit; one destroyed first is never reported. Pending replacement realms prevent transfer of old realms,
 *   whose delayed destruction must not be confused with initial about:blank realm reuse.
 */
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as BidiBrowser from "../bidi-protocol/Browser.ts"
import * as BrowsingContext from "../bidi-protocol/BrowsingContext.ts"
import * as BidiNetwork from "../bidi-protocol/Network.ts"
import * as Session from "../bidi-protocol/Session.ts"
import * as Browser from "../Browser.ts"
import * as Protocol from "../protocol/Protocol.ts"
import type * as Transport from "../protocol/Transport.ts"
import * as L1Target from "../Target.ts"
import * as Adapter from "./adapter.ts"
import * as Kit from "./adapterKit.ts"
import * as Capture from "./bidiAdapter/capture.ts"
import * as CaptureGuard from "./bidiAdapter/captureGuard.ts"
import * as Contexts from "./bidiAdapter/contexts.ts"
import * as Declare from "./bidiAdapter/declare.ts"
import * as Evaluation from "./bidiAdapter/evaluation.ts"
import * as Geometry from "./bidiAdapter/geometry.ts"
import * as HostBridge from "./bidiAdapter/hostBridge.ts"
import * as Input from "./bidiAdapter/input.ts"
import * as Navigation from "./bidiAdapter/navigation.ts"
import * as Network from "./bidiAdapter/network.ts"
import * as Obligations from "./bidiAdapter/obligations.ts"
import * as OwnerlessWorkers from "./bidiAdapter/ownerlessWorkers.ts"
import * as Preloads from "./bidiAdapter/preloads.ts"
import * as State from "./bidiAdapter/state.ts"
import * as Storage from "./bidiAdapter/storage.ts"
import * as SystemAccess from "./bidiAdapter/systemAccess.ts"
import * as Tree from "./bidiAdapter/tree.ts"
import * as Windows from "./bidiAdapter/windows.ts"
import * as BidiWire from "./bidiWire.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Declarations from "./declarations.ts"
import * as Launch from "./launch.ts"
import { mediaCapabilities } from "./mediaEmulation.ts"
import * as ProtocolClient from "./protocolClient.ts"
import * as Proxy from "./proxy.ts"

// ── Capabilities ──────────────────────────────────────────────────────────────────────────────────────────

/** The backend's capabilities, for a browser it connected to; the documentation tools read them too. */
export const capabilities = (
  info: Browser.Info,
  ownership: Adapter.ConnectOptions["ownership"],
  access: SystemAccess.Access = SystemAccess.noAccess
) => {
  const systemAccess = access.scripts
  const evidence = `BiDi adapter static profile, ${info.product} ${info.version}`
  const entry = (
    name: string,
    status: Browser.CapabilityEntry["status"],
    limitations: ReadonlyArray<string> = []
  ): Browser.CapabilityEntry => ({ name, status, evidence, limitations: [...limitations] })
  return new Browser.CapabilitySet({
    entries: [
      entry("network.sizes", "partial", [
        "context opt-in; native counts only; ambiguous cache and redirect evidence unavailable"
      ]),
      entry("network.sizes.request", "partial", ["sent header bytes only; no proven native sent body counts"]),
      entry("browser.close", "supported"),
      entry("network.sizes.responseHeaders", "supported"),
      entry("network.sizes.responseBody", "supported"),
      entry("network.sizes.encoded", "supported"),
      entry("network.sizes.decoded", "unsupported"),
      entry("network.bodyChunks", "unsupported", ["a streamed body is read whole once it has loaded"]),
      entry("network.timing.redirect", "supported"),
      entry("network.timing", "partial", [
        "context-creation opt-in; bounded original-instance observations with live owners",
        "missing native phases remain unavailable; TLS timing is not exposed",
        "successful completion only; redirect end may be an observation bound"
      ]),
      entry("input.frameBoundaries", "supported"),
      entry("input.topLevelDesignMode", "unsupported", [
        "Firefox cannot focus an input in a top-level design-mode document; native typing reaches the document body"
      ]),
      entry("userContexts", "supported"),
      entry("acceptInsecureCerts", "supported", ["native browser.createUserContext setting"]),
      entry("clientCertificates", ownership === "launched" ? "partial" : "unsupported", [
        "a loopback proxy per context, which forwards plain HTTP unchanged; needs a launched Firefox; not with proxy"
      ]),
      entry("userContexts.proxy", "supported", [
        "http, socks5 and socks4 endpoints for HTTP, HTTPS and WebSocket destinations; .domain bypass matches subdomains only; loopback and link-local go through the proxy, except loopback on an attached Firefox whose profile doesn't set network.proxy.allow_hijacking_localhost"
      ]),
      entry("userContexts.proxy.socks4", "supported", ["names are resolved at the proxy (SOCKS4a)"]),
      entry("userContexts.proxy.https", "unsupported", ["BiDi proxy settings have no TLS connection to the proxy"]),
      entry("userContexts.proxy.socksCredentials", "unsupported", ["the browser offers no SOCKS authentication"]),
      entry("userContexts.proxy.bypassSuffix", "supported"),
      entry("userContexts.proxy.credentials", ownership === "launched" ? "partial" : "unsupported", [
        "requires a freshly launched browser; one credential pair per proxy endpoint for the connection lifetime"
      ]),
      entry("boundingBox.frameTransforms", "partial", [
        "A frame that perspective or preserved 3D depth takes out of its plane, or on a motion path with an automatic angle over a shape other than path(), at a corner of one, or at a distance other than a length, a percentage, or calc() of one of each, has Unsupported boxes; actions on elements in it time out, and page.mouse input into it is Unsupported where it is cross-site"
      ]),
      entry("isolatedWorlds", "supported"),
      entry("pauseOnStart.frames", "supported", [
        "nothing is paused: WebDriver BiDi applies the context's scripts and settings to each new document itself"
      ]),
      entry("pauseOnStart.workers", "unsupported", ["preload scripts don't run in workers"]),
      entry("initScripts.workers", "unsupported", ["WebDriver BiDi's preload scripts run in documents only"]),
      entry("initScripts.reusedWindow", "partial", [
        "a same-origin iframe's first document, and that of a same-origin popup that keeps its opener, keep the " +
        "window of their initial `about:blank` one, and WebDriver BiDi runs preload scripts only in a new window, so " +
        "a script runs once, in the blank document: what it put on `window` carries over, but the loaded document " +
        "gets no run of its own"
      ]),
      entry("network.serviceWorkers", "unsupported", ["service and shared workers aren't attached"]),
      entry("pauseOnStart.popups", "supported", [
        "nothing is paused: WebDriver BiDi applies the context's scripts and settings to each new popup itself"
      ]),
      entry("input.native", "unsupported", ["WebDriver actions, not native input"]),
      entry("input.webdriver", "supported"),
      entry("upload.folders", "unsupported", [
        "WebDriver BiDi's input.setFiles takes files only: Firefox answers a folder with `unsupported operation`"
      ]),
      entry("webSocketRouting", "partial", ["explicit script consent; admission ceilings; main-world WebSocket only"]),
      entry("interception.request", "supported"),
      entry("interception.response", "supported"),
      entry("interception.auth", "supported"),
      entry("network.challenges", "supported"),
      entry("bodies", "supported", ["only with a body collection declared before the request"]),
      entry("console", "partial", [
        "a dedicated worker's messages are attributed to its page, and shared and service workers' aren't reported",
        "an array's holes read as `undefined`, since Firefox serializes an array without them",
        "a message with an `Error` keeps Firefox's own text, in which an object reads as its class (`Object(1)`), " +
        "since Firefox serializes an `Error` without its message",
        "the text around an object a `%o` or `%O` format takes is separated from it by an extra space"
      ]),
      entry("console.arguments", "partial", [
        "an argument holds its value as Firefox serialized it at the call, so `evaluate` gets a copy, except that a " +
        "node is the page's own",
        "an argument with no by-value form, such as a function, fails `NotSerializable` when read",
        "when the first argument is a format string, the arguments are what Firefox made of the format, not the call's"
      ]),
      entry("console.source", "unsupported", [
        "the browser's own messages, such as a CSP violation or a CORS failure, arrive as uncaught exceptions, as " +
        "Firefox sends them as script errors, so every console message is the page's"
      ]),
      entry("console.method", "partial", [
        "`console.groupEnd` and `console.clear` write no message, since Firefox sends none for them"
      ]),
      entry("console.scriptIds", "unsupported", [
        "a stack frame and a location have no script id, since Firefox's stack frames name none"
      ]),
      entry("console.frame", "partial", [
        "a frame's messages name no frame while it has a dedicated worker running, since Firefox sends the worker's " +
        "messages as its owner's; nor do a replaced document's late messages if it had one"
      ]),
      entry("requests.cause", "partial", [
        "every request's cause is `Other`, since Firefox reports every request's initiator as `other`"
      ]),
      entry("prompts", "supported"),
      entry("prompts.kind", "supported"),
      entry("navigation.sameDocument", "supported"),
      entry("frames.readiness", "supported"),
      entry("navigation.referrer", "unsupported", ["WebDriver BiDi's navigate takes no referrer"]),
      entry("navigation.referrerPolicy", "unsupported", ["WebDriver BiDi's navigate takes no referrer policy"]),
      entry("navigation.traverse", "supported"),
      entry("frames.contentFrame", "supported"),
      entry("screenshot.format", "supported"),
      entry("storageState.opfs", "supported"),
      entry("storageState.closedFileHistory", "unsupported", [
        "file storage and file-top child partitions survive page closure; replacement refuses for the context lifetime"
      ]),
      entry("storageState.closedOpaqueHistory", "unsupported", [
        "opaque partition reachability across surviving descendants and workers is not established; replacement conservatively refuses for the context lifetime"
      ]),
      entry("storageState.partitioned", "supported"),
      entry("storageState.partitioned.crossSiteAncestor", "supported"),
      entry("popups.opener", "supported"),
      entry("network.responseBody.terminalRedirect", "unsupported", [
        "Firefox does not answer network.getData for a terminal response with status 301, 302, 303, 307, or 308 without a Location header"
      ]),
      entry("network.responseBody.textBytes", "unsupported", [
        "Firefox sends a textual response's body as text, a body that is not valid UTF-8 as Latin-1 text, and can drop final bytes that look like an unfinished UTF-8 character"
      ]),
      entry("network.requestBody.redirects", "unsupported", ["redirected hops cannot be addressed independently"]),
      entry("network.requestBody.absence", "partial", ["zero body size conflates empty payload with absence"]),
      entry("network.requestBody.empty", "unsupported", ["empty payload and no payload both report zero body size"]),
      entry("network.requestBody.multipart", "supported", []),
      entry("network.requestBody.bytes", "partial", [
        "requires collection before the request; redirected bodies cannot be addressed independently"
      ]),
      entry("network.requestBody.text", "partial", [
        "requires a complete collected body; redirected bodies cannot be addressed independently"
      ]),
      entry("network.failure", "partial", ["BiDi reports failure text without a cancellation flag"]),
      entry("network.headersSent", "supported"),
      entry("input.touch", "supported"),
      entry("close.runBeforeUnload", "supported"),
      entry(
        "fileChooser",
        "partial",
        ownership === "launched"
          ? ["the input gets a cancel event as the chooser opens, before any decision"]
          : [
            "an attached session leaves file choosers to the browser, since a session's prompt settings are the whole browser's and dismissing would cancel the user's own"
          ]
      ),
      ownership === "launched"
        ? entry("fileChooser.detachedInput", "supported")
        : entry("fileChooser.detachedInput", "unsupported", [
          "an attached session leaves file choosers to the browser"
        ]),
      entry("upload.otherWindowInput", "supported"),
      entry("upload.replacedNode", "supported"),
      entry("downloads", "supported"),
      entry("downloads.progress", "unsupported", ["WebDriver BiDi reports a download's start and end only"]),
      access.downloads._tag === "Present"
        ? entry("downloads.cancel", "supported")
        : entry("downloads.cancel", "unsupported", [SystemAccess.cancelHint(access.downloads)]),
      entry("screenshot", "supported"),
      entry("pdf", "supported"),
      entry("evaluation.userActivation", "supported"),
      entry("input.insertText", "partial", [
        "WebDriver BiDi has no command for it, so Strider inserts the text with the page's editing command, which sends no key events, and dispatches the beforeinput before it itself, untrusted (isTrusted is false), since WebDriver BiDi sends none"
      ]),
      entry("input.pointerModifiers", "supported", ["modifiers are held as keys; a mouse event's flags are ignored"]),
      entry("input.sideButtons", "supported"),
      entry("input.fractionalPointer", "partial", [
        "Strider sends the exact point, but Firefox delivers pointer events at whole pixels, up to half a pixel away"
      ]),
      entry("hitTest.shadowHostBoxes", "partial", [
        "inside a shadow root, Firefox's hit test leaves out the host's own boxes, so content under a host's covering pseudo-element counts as ready in a trial or readiness check; a real click is still stopped when its first event lands on the host"
      ]),
      entry("input.keyboardLayout", "partial", [
        "WebDriver BiDi sends a key as its value: the code is Firefox's for that key on a US keyboard, and there is no AltGr or dead key"
      ]),
      entry("input.mediaKeys", "unsupported", ["WebDriver has no keys for the audio and media keys"]),
      entry("input.modifierSides", "unsupported", [
        "Firefox tracks a held key by its value, so a modifier's two sides are one key, released at the first release"
      ]),
      entry("input.dragAndDrop", "unsupported", [
        "Firefox starts an HTML drag from WebDriver actions, and never drops it"
      ]),
      entry("webSocketFrames", "unsupported", ["WebDriver BiDi has no WebSocket frame events"]),
      entry("networkConnections", "unsupported", [
        "WebDriver BiDi reports a WebSocket's handshake as a request, and not its frames or its close; " +
        "observeWebSockets({ implementation: \"script\" }) reports them through a page script"
      ]),
      entry("networkConnections.eventSource", "unsupported", ["WebDriver BiDi reports an EventSource as a request"]),
      entry("networkConnections.script", "partial", Adapter.scriptConnectionLimitations),
      entry("workers.shared", "unsupported", [
        "Firefox reports a shared worker's realm with no context or user context, and a subscription to a user " +
        "context receives none"
      ]),
      entry("workers.service", "unsupported", [
        "Firefox reports a service worker's realm with no context, user context, or scope, and a subscription to a " +
        "user context receives none"
      ]),
      entry("workers.evaluate", "unsupported", ["Firefox can't evaluate in a worker realm"]),
      entry("exceptions.kind", "partial", ["an unhandled rejection is reported as a throw, so its kind is unknown"]),
      entry("exceptions.location", "partial", [
        "a script that doesn't parse has no location, since Firefox sends its syntax error with no stack and names no " +
        "script"
      ]),
      entry("exceptions.thrownValue", "unsupported", [
        "WebDriver BiDi sends an uncaught exception's text and frames but not the thrown value, so a thrown value " +
        "that isn't an Error, such as a string, has a stack written from its frames"
      ]),
      entry("network.servedBy", "partial", [
        "a cache and a service worker look alike: both are cacheOrServiceWorker (Firefox's fromCache)"
      ]),
      entry("cookies", "supported"),
      entry("permissions", "supported", ["granted per origin; reset sets the ones granted here back to prompt"]),
      entry("permissions.anyOrigin", "unsupported", ["WebDriver BiDi grants a permission to one origin"]),
      entry("permissions.localNetwork", "unsupported", [
        "Firefox has no local-network-access, local-network or loopback-network permission and refuses their names; it doesn't hold back a public page's requests to a loopback address"
      ]),
      entry("interception.responseBody", "unsupported", [
        "Firefox's network.getData doesn't answer for a response paused as it starts until it's continued"
      ]),
      entry("interception.responseFulfill", "unsupported", [
        "Firefox refuses network.provideResponse's body and status there as an unsupported operation"
      ]),
      entry("interception.fulfillCharset", "supported"),
      entry("interception.fulfillSetCookie", "supported"),
      entry("interception.responseHeaders", "supported"),
      entry("interception.continueUrl", "partial", [Obligations.continueUrlLimit]),
      entry("interception.abortReason", "unsupported", ["WebDriver BiDi has one failure for every reason"]),
      entry("interception.redirects", "supported"),
      entry("emulation.viewport", "supported"),
      entry("emulation.viewport.mobile", "unsupported", [
        "Firefox 158 answers unknown command to emulation.setViewportMetaOverride"
      ]),
      entry("emulation.viewport.deviceScaleFactor", "supported"),
      entry("emulation.userAgent", "supported"),
      entry("emulation.userAgent.sharedWorkers", "unsupported", ["service and shared workers aren't attached"]),
      entry("emulation.userAgent.dedicatedWorkerRequests", "unsupported", [
        "a dedicated worker's requests send the browser's own user-agent header; its navigator.userAgent is emulated " +
        "as the worker starts"
      ]),
      entry("emulation.clientHints", "unsupported", ["Firefox doesn't implement user-agent client hints"]),
      entry("emulation.locale", "supported"),
      entry("emulation.timezone", "supported"),
      entry("emulation.geolocation", "supported"),
      entry("emulation.geolocation.unavailable", "unsupported", ["Firefox rejects an unavailable position"]),
      entry("emulation.media", "unsupported", ["Firefox doesn't implement emulation.setMediaFeaturesOverride"]),
      ...mediaCapabilities.map((name) =>
        entry(name, "unsupported", ["Firefox doesn't implement emulation.setMediaFeaturesOverride"])
      ),
      entry("emulation.network.offline", "supported"),
      entry("emulation.network.throttling", "unsupported", ["WebDriver BiDi can only take a page offline"]),
      entry("emulation.cpuSlowdown", "unsupported", ["WebDriver BiDi has no CPU throttling"]),
      ...(systemAccess._tag === "Present"
        ? [entry("emulation.javaScript", "supported"), entry("emulation.javaScript.disabled", "supported")]
        : systemAccess._tag === "Missing"
        ? [
          entry("emulation.javaScript", "unsupported", [SystemAccess.missingHint(systemAccess)]),
          entry("emulation.javaScript.disabled", "unsupported", [
            SystemAccess.missingHint(systemAccess)
          ])
        ]
        : [
          entry("emulation.javaScript", "unsupported", ["Firefox doesn't implement emulation.setScriptingEnabled"]),
          entry("emulation.javaScript.disabled", "unsupported", [SystemAccess.notAllowedHint])
        ]),
      entry("emulation.extraHTTPHeaders", "supported"),
      entry("emulation.serviceWorkers", "partial", [
        "only in a new context's options: Firefox can't send requests past a worker already registered"
      ]),
      entry("emulation.serviceWorkers.existing", "unsupported", [
        "Firefox can't send requests past a worker already registered"
      ]),
      entry("emulation.touch", "unsupported", ["Firefox 158 answers unknown command to emulation.setTouchOverride"]),
      entry("emulation.focus", "unsupported", ["WebDriver BiDi has no focus emulation"]),
      entry("bypassCSP", "unsupported", ["Firefox doesn't implement browsingContext.setBypassCSP"]),
      entry("screenshot.crossSiteFrames", "supported"),
      entry("screenshot.cssScale", "partial", [Capture.cssBelowOne]),
      entry("screenshot.clipScale", "unsupported", ["WebDriver BiDi captures a clip at its size"]),
      entry("screenshot.omitBackground", "unsupported", ["WebDriver BiDi has no background override"]),
      entry("pdf.headerFooter", "unsupported", ["WebDriver BiDi prints no header or footer"]),
      entry("pdf.preferCssPageSize", "unsupported", ["WebDriver BiDi prints at the size it is given"]),
      entry("pdf.tagged", "unsupported", ["WebDriver BiDi prints no tagged PDF"]),
      entry("pdf.outline", "unsupported", ["WebDriver BiDi prints no document outline"]),
      entry("cookies.partitioned", "supported", ["set and removed in the partition of a top-level site"]),
      entry("cookies.partitioned.reported", "unsupported", [
        "Firefox's cookie list doesn't say which partition a cookie is in"
      ]),
      entry("cookies.partitioned.crossSiteAncestor", "unsupported", [
        "Firefox's partitions are named by their top-level site alone, with no cross-site ancestor"
      ]),
      entry("cookies.nameless", "unsupported", ["Firefox's storage.setCookie refuses a cookie with an empty name"]),
      entry("snapshot.clickListeners", "unsupported", ["WebDriver BiDi can't list event listeners"]),
      entry("capability.virtualAuthenticator", "unsupported", [
        "Firefox implements authenticators through classic WebDriver, not this BiDi transport"
      ]),
      entry("capability.axTree", "unsupported", ["WebDriver BiDi has no accessibility tree"]),
      entry("capability.overlay", "supported", ["drawn in the page, so screenshots show it too"]),
      entry("capability.screencast", "unsupported", [
        "Firefox's browsingContext.startScreencast records a WebM file on the browser's host, and streams no frames"
      ]),
      ownership === "launched"
        ? entry("capability.video", "supported", [
          "written to the given path, or else where the page's context downloads to",
          "the size is a box the page fits inside with its shape kept, unpadded; the frame rate is a ceiling"
        ])
        : entry("capability.video", "unsupported", [
          "Firefox writes the file on its own host, out of the program's reach"
        ])
    ]
  })
}
/** Settings for connecting the BiDi adapter. */
export interface ConnectOptions extends Adapter.ConnectOptions {
  /**
   * Whether to start a session with `session.new`, as a browser's `/session` endpoint needs, or use the one
   * the connection already has.
   *
   * @default "new"
   */
  readonly session?: "new" | "existing" | undefined
  /**
   * The launched process's exit. With it, a launched browser's connection closes the browser with
   * `browser.close` as its scope closes, and waits for the exit, so the browser writes its profile before anything
   * signals it, unless `temporaryProfile` is set. Defaults to `launched.handle.exitCode` when `launched` is provided.
   */
  readonly exited?: Effect.Effect<unknown, unknown> | undefined
  /**
   * The browser process Strider started. Used to detect exits during the handshake and to supply `exited`
   * for graceful close when it is omitted.
   */
  readonly launched?: Launch.Launched | undefined
  /**
   * Whether the launched browser's profile is a temporary one that nothing is to be saved from, so not one whose startup
   * cache is wanted. Its connection then signals the browser as its scope closes, in place of `browser.close` and
   * `session.end`: there is nothing to keep.
   *
   * @default false
   */
  readonly temporaryProfile?: boolean | undefined
  /**
   * Whether the launch named `allowSystemAccess`, so Firefox's privileged channel is open and Strider may use it.
   * Only a launched browser's connection uses it.
   *
   * @default false
   */
  readonly allowSystemAccess?: boolean | undefined
  /**
   * Whether the launched Firefox blocks a page from sending its own tab to most `data:` URLs, as its preferences say.
   * Set it `false` only where they turn that off. A connection to a running Firefox can't read them.
   *
   * @default true
   */
  readonly blocksDataNavigation?: boolean | undefined
  /**
   * What the launched browser's files are read through: a recording's file is checked for a frame before it is
   * handed back. Without it, a launched browser's connection refuses to record video.
   */
  readonly fileSystem?: FileSystem.FileSystem | undefined
}

// ── The fold ──────────────────────────────────────────────────────────────────────────────────────────────

/** Every event the fold handles, each with its handler. */
const handlers = Kit.handlers<State.Event>()
Contexts.register(handlers)
Navigation.register(handlers)
Evaluation.register(handlers)
Network.register(handlers)
Obligations.register(handlers)

/**
 * A fresh tree of the browsing contexts, how far the session's events had come when it was taken, and the blank tabs
 * whose creation had answered when it was asked for, which it lists unless they have closed.
 */
const snapshot = (state: State.State) =>
  Effect.suspend(() => {
    const blanks = new Set(Windows.of(state).blanks)
    return Effect.map(
      state.root().sendSequenced(BrowsingContext.getTree({})),
      ({ received, result }) => ({ tree: result, received, blanks })
    )
  })

const fold = (state: State.State): ProtocolClient.Fold => ({
  events: handlers.events,
  apply: (_session, method, params, received) =>
    Effect.suspend(() => {
      handlers.apply(method, params, { state, received })
      CaptureGuard.observe(state, received)
      return state.buffer.flush
    }),
  lost: (session) =>
    Effect.sync(() => {
      // Rebuild from a fresh tree: contexts that are gone end, new ones are adopted
      state.control.sync(
        session,
        Effect.map(snapshot(state), ({ blanks, received, tree }) => ({
          through: received,
          apply: Effect.suspend(() => {
            Tree.reconcile(state, tree, blanks)
            CaptureGuard.observe(state, received)
            return state.buffer.flush
          })
        }))
      )
    }),
  ended: (_session, reason) =>
    Effect.suspend(() => {
      state.sessionEnded = true
      Preloads.clear(state)
      if (reason.why === "connectionLost") {
        State.releaseProxy(state)
        Capture.screencastsLost(state)
      }
      if (reason.why === "connectionLost" || reason.why === "modelUnavailable") {
        const why: L1Target.CloseReason = reason.why === "connectionLost"
          ? Kit.closed(state)
          : new L1Target.ModelUnavailable({})
        for (const navigable of Array.from(state.navigables.values())) {
          if (navigable.parent === undefined) {
            Tree.removeNavigable(state, navigable, why, `bidi: the session ended (${reason.why})`)
          }
        }
      }
      return state.buffer.flush
    })
})

// ── Connecting ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Gives a restored page's documents the channel of each host bridge that reconnects: Firefox 158 keeps a restored
 * document's globals, but a channel it held from before sends nothing. A restored iframe's realm joins its document as
 * the frame is added, or once Firefox is asked for it, so each document's is asked for.
 */
const restored = (state: State.State, document: L1Target.DocumentId) =>
  Effect.suspend(() => {
    const page = state.documents.get(document)?.navigable.page
    if (page === undefined || state.hostBridges.size === 0) return Effect.void
    return Effect.forEach(
      Array.from(state.documents.values()).filter((each) =>
        each.navigable.page === page && each.navigable.document === each
      ),
      (each) =>
        Evaluation.realm(state, each.id, { _tag: "Main" }).pipe(
          Effect.flatMap((id) => {
            const realm = state.realmsById.get(id)
            return realm === undefined ? Effect.void : HostBridge.reconnect(state, realm)
          }),
          // A document that has gone needs no channel
          Effect.ignore
        ),
      { concurrency: "unbounded", discard: true }
    )
  })

/**
 * Connects the BiDi adapter over a transport. The connection lives as long as the scope.
 *
 * For a launched browser, a lost connection during the handshake waits up to the launch deadline for a confirmed
 * exit. A confirmed exit fails with `ProcessExited` and includes the exit code and stderr. If no exit is confirmed
 * by the deadline, the failure is `ConnectionFailed`. A launched browser's command unanswered at its operation's
 * deadline fails with the operation's `Timeout`, naming it (`Launch.byCommandDeadline`). Attached connections and
 * other handshake errors fail with `ConnectionFailed` immediately. When `options.exited` is omitted, the launched
 * process supplies it for graceful close.
 */
export const connect = Effect.fnUntraced(
  function*(transport: Transport.Transport, options: ConnectOptions) {
    const buffer = yield* Kit.makeFactBuffer(options.sink)
    const cleanupScope = yield* Effect.scope
    let state!: State.State
    let root!: ProtocolClient.Session
    let connected = false
    const launched = options.ownership === "launched" ? options.launched : undefined
    const client = yield* ProtocolClient.make(transport, BidiWire.wire, {
      beforeRemoteLoss: launched === undefined ?
        undefined :
        () => connected ? Launch.observeDisconnect(state, Launch.disconnectReason(launched.handle)) : Effect.void,
      fold: (control) => {
        buffer.connect(control)
        state = State.make({
          cleanupScope,
          connect: options,
          ids: Kit.makeIds(),
          buffer,
          control,
          root: () => root,
          fileSystem: options.fileSystem,
          blocksDataNavigation: options.blocksDataNavigation
        })
        return fold(state)
      }
    })
    root = client.root
    yield* Effect.addFinalizer(() => Effect.sync(() => State.releaseProxy(state)))
    const on = Protocol.on(root)

    const failConnect = (error: Protocol.ProtocolError) =>
      Launch.handshakeFailed(
        error,
        error.message.includes("Maximum number of active sessions")
          ? ": Firefox allows one WebDriver BiDi session at a time, and another client holds it; a session ends with session.end, not when its connection closes, or with the browser"
          : "",
        options.launched
      )
    // The launched browser to signal, where its profile goes with it
    const discarded = options.temporaryProfile === true ? launched : undefined
    const handshake = Effect.gen(function*() {
      if (options.ownership === "launched") yield* state.setupWait.connecting
      let product = "WebDriver BiDi"
      let version = ""
      if ((options.session ?? "new") === "new") {
        const created = yield* Session.new_({
          capabilities: {
            alwaysMatch: {
              // The session's setting is its default context's; a context it creates states its own
              ...(options.acceptInsecureCerts === true ? { acceptInsecureCerts: true } : {}),
              // The session's proxy is the whole browser's, which a launch gives its default context
              ...(options.proxy === undefined ? {} : { proxy: Contexts.bidiProxy(options.proxy) }),
              // A session's prompt settings are the whole browser's: an attached one leaves the user's file choosers
              // alone
              unhandledPromptBehavior: {
                default: "ignore",
                file: options.ownership === "launched" ? "dismiss" : "ignore"
              }
            }
          }
        }).pipe(on, Effect.catch(failConnect))
        product = created.capabilities.browserName
        version = created.capabilities.browserVersion
        // Firefox keeps a session after its socket closes, and allows one: a session this connection started ends
        // with it, or every later client is refused until the browser restarts
        // A signaled browser's session ends with its process
        if (discarded === undefined) {
          yield* Effect.addFinalizer(() =>
            Session.end().pipe(
              on,
              // It runs as the connection closes, long after the launch's deadline
              Effect.provideService(ProtocolClient.CommandDeadline, Option.none()),
              Effect.timeoutOption("1 second"),
              Effect.ignore,
              BrowserClock.onLive
            )
          )
        }
      }
      const info = new Browser.Info({ product, version, protocol: "bidi", revision: version })
      // The default context is mapped before subscribing: Firefox reports the contexts that exist as the subscription
      // is answered, and a tab in `"default"` mapped before it would land in a context of its own
      yield* buffer.run(() => buffer.emit({ _tag: "UserContextAdded", context: state.defaultContext, isDefault: true }))
      yield* Session.subscribe({ events: ["browsingContext", "script", "network", "log", "input"] }).pipe(
        on,
        Effect.catch(failConnect)
      )
      if (options.proxy !== undefined) {
        const entry = state.contexts.get(state.defaultContext)!
        entry.proxy = options.proxy
        // Firefox caches a proxy's credentials for the browser, so a context created for the same endpoint keeps them
        state.proxyBindings.set(Proxy.endpoint(options.proxy), {
          credentials: options.proxy.credentials,
          pending: 0,
          retained: true
        })
        if (options.proxy.credentials !== undefined) {
          const { intercept } = yield* BidiNetwork.addIntercept({ phases: ["authRequired"] }).pipe(
            on,
            Effect.catch(failConnect)
          )
          entry.proxyIntercept = intercept
          entry.proxyAttempts = new Set()
        }
      }
      // An attached browser's contexts, empty ones too, are asked for alongside its tree: no event announces them, and
      // a launched browser's fresh profile has none
      const [{ blanks, tree }, userContexts] = yield* Effect.all([
        snapshot(state),
        options.ownership === "launched"
          ? Effect.succeed(Option.none())
          : BidiBrowser.getUserContexts().pipe(on, Effect.option)
      ], { concurrency: "unbounded" }).pipe(Effect.catch(failConnect))
      yield* buffer.run(() => {
        if (Option.isSome(userContexts)) {
          for (const { userContext } of userContexts.value.userContexts) Tree.contextFor(state, userContext)
        }
        Tree.reconcile(state, tree, blanks)
        state.adopting = false
      })
      yield* OwnerlessWorkers.adopt(state).pipe(Effect.catch(failConnect))
      if (options.ownership === "launched" && options.allowSystemAccess === true) {
        const access = yield* SystemAccess.check(state, version)
        state.systemAccess = access.scripts
        state.downloadAccess = access.downloads
      }
      return info
    })
    const connecting = options.launched === undefined
      ? handshake
      : Launch.duringHandshake(options.launched, "The browser exited during the WebDriver BiDi handshake", handshake)
    const info = yield* (options.ownership === "launched" ? Launch.byCommandDeadline(connecting) : connecting)
    state.setupWait.connected()
    connected = true
    const capabilitySet = yield* SubscriptionRef.make(
      capabilities(info, options.ownership, { scripts: state.systemAccess, downloads: state.downloadAccess })
    )
    // Registered once connected, and last, so it runs first: `browser.close` ends the session itself, so it comes
    // before `session.end`, and the connection stays open until the process exits
    const exited = options.exited ?? options.launched?.handle.exitCode
    if (options.ownership === "launched" && exited !== undefined) {
      // Where nothing of the profile is kept, Firefox isn't asked to quit, which saves it, but signaled
      const end: Effect.Effect<unknown, unknown> = discarded === undefined
        ? BidiBrowser.close().pipe(on)
        // Marked first, so the connection's loss isn't read as a crash. One that already exited, as after
        // `Browser.close`, isn't signaled
        : Kit.closing(state)(new L1Target.BrowserClosed({})).pipe(
          Effect.andThen(discarded.handle.isRunning),
          Effect.flatMap((running) => running ? discarded.handle.kill() : Effect.void)
        )
      yield* Effect.addFinalizer(() =>
        Launch.closeGracefully("Firefox.close", Effect.andThen(Capture.stopScreencasts(state), end), exited)
      )
    }
    // A browser Strider didn't launch outlives the connection: the blank tabs that keep its windows, Strider's own,
    // close before the session ends
    if (options.ownership !== "launched") {
      yield* Effect.addFinalizer(() =>
        Windows.closeAll(state).pipe(Effect.timeoutOption("1 second"), Effect.ignore, BrowserClock.onLive)
      )
    }

    return {
      ownership: options.ownership,
      info,
      capabilities: capabilitySet,
      pauseScope: "context",
      continueKeepsCookie: true,
      defaultFocus: "system",
      closing: Kit.closing(state),
      closeBrowser: () =>
        Kit.closeBrowser(
          state,
          // Firefox leaves an empty file of a screencast running as it exits, so each is stopped first
          Effect.andThen(Capture.stopScreencasts(state), BidiBrowser.close().pipe(on)),
          options.ownership === "launched" && exited !== undefined ? exited : client.closed
        ),
      // Its `historyUpdated` is also what a `history.pushState` to the same URL sends
      reportsDocumentOpen: false,
      answersUnderDialog: true,
      writesJpeg: true,
      defaultContext: state.defaultContext,
      closed: client.closed,
      processEnd: launched === undefined ? undefined : () => state.processEnd,
      createUserContext: (options) => Contexts.createUserContext(state, options),
      removeUserContext: (id) => Contexts.removeUserContext(state, id),
      createPage: (id) => Contexts.createPage(state, id),
      closePage: (id, options) => Contexts.closePage(state, id, options),
      viewportSize: (id) =>
        Effect.map(
          State.navigableById(state, id),
          (page) => Declarations.viewportSize(state.registry, State.placement(page))
        ),
      activatePage: (id) => Contexts.activatePage(state, id),
      collectGarbage: (id) => Contexts.collectGarbage(state, id),
      navigate: (id, url, options) => Navigation.navigate(state, id, url, options),
      reload: (id, options) => Navigation.reload(state, id, options),
      traverse: (id, delta) => Navigation.traverse(state, id, delta),
      restored: (document) => restored(state, document),
      realm: (document, world) => Evaluation.realm(state, document, world),
      worldHeld: () => false,
      settled: (id, lost) => Evaluation.settled(state, id, lost),
      announced: (id) => Contexts.announced(state, id),
      evaluate: (realm, call) => Evaluation.evaluate(state, realm, call),
      releaseHandles: (list) => Evaluation.releaseHandles(state, list),
      textInsertion: "beforeInputAndEditingCommand",
      answersInTurn: true,
      guardReports: Evaluation.strayGuardChannel,
      dispatchInput: (page, events, frame, lands) => Input.dispatchInput(state, page, events, frame, lands),
      contentFrame: (node) => Input.contentFrame(state, node),
      releaseNodes: () => Effect.void,
      geometry: (node, kind) => Geometry.read(state, node, kind),
      setInputFiles: (node, files) => Input.setInputFiles(state, node, files),
      resolve: (obligation, decision) => Obligations.resolve(state, obligation, decision),
      pausedRequestBody: (obligation) => Obligations.pausedRequestBody(state, obligation),
      pausedResponseBody: (obligation) => Obligations.pausedResponseBody(state, obligation),
      // A response change is continued, with the body as it arrives
      continuedResponseBody: () => Effect.succeed(Option.none()),
      closingPages: (wait) => {
        state.closingWait = wait
      },
      declare: (scope, declaration) => Declare.declare(state, scope, declaration),
      captureGuard: { run: (page, effect) => CaptureGuard.guard(state, page, effect) },
      screenshot: (page, options) => Capture.screenshot(state, page, options),
      pdf: (page, options) => Capture.pdf(state, page, options),
      pdfStream: (page, options) => Capture.pdfStream(state, page, options),
      focusedElement: (document, world) => Input.focusedElement(state, document, world),
      accessibilityTree: () =>
        Effect.fail(Kit.unsupported("capability.axTree", "WebDriver BiDi has no accessibility tree")),
      screencast: () =>
        Effect.fail(
          Kit.unsupported(
            "capability.screencast",
            "Firefox's browsingContext.startScreencast records a WebM file on the browser's host, and streams no frames"
          )
        ),
      video: (page, options) => Capture.video(state, page, options),
      createAuthenticator: () =>
        Effect.fail(
          Kit.unsupported("capability.virtualAuthenticator", "Native virtual authenticators require Chromium CDP")
        ),
      releaseAuthenticator: () => Effect.void,
      authenticatorCredentials: () =>
        Effect.fail(
          Kit.unsupported("capability.virtualAuthenticator", "Native virtual authenticators require Chromium CDP")
        ),
      updateAuthenticator: () =>
        Effect.fail(
          Kit.unsupported("capability.virtualAuthenticator", "Native virtual authenticators require Chromium CDP")
        ),
      cookies: (context, within) => Storage.cookies(state, context, within),
      setCookies: (context, list) => Storage.setCookies(state, context, list),
      deleteCookies: (context, list) => Storage.deleteCookies(state, context, list),
      clearCookies: (context) => Storage.clearCookies(state, context),
      permissionNames: (name) => [name],
      fulfilledContent: Obligations.fulfilledContent,
      grantPermissions: (context, origin, permissions, setting) =>
        Storage.grantPermissions(state, context, origin, permissions, setting),
      resetPermissions: (context) => Storage.resetPermissions(state, context),
      responseBody: (hop) => Network.responseBody(state, hop),
      captureRequestBody: (request, limit) => Network.captureRequestBody(state, request, limit),
      requestBody: (hop) => Network.requestBody(state, hop),
      downloadPath: (download) => Contexts.downloadPath(state, download),
      cancelDownload: (download) => Contexts.cancelDownload(state, download)
    } satisfies Adapter.AdapterConnection
  }
) as Launch.Connect<ConnectOptions>
