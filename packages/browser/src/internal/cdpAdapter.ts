/**
 * The CDP backend adapter (PROTOCOL.md, Backend adapters). It keeps the correlation tables from CDP's ids to L1's,
 * folds CDP's events into facts, configures every new target before its scripts run, and carries out L1's
 * operations.
 *
 * It is built on the adapter kit (`adapterKit.ts`): its state is one object (`cdpAdapter/state.ts`), and each part
 * of it a module that takes the state: targets and their gate (`targets.ts`), frames and navigations
 * (`navigation.ts`), realms and evaluation (`evaluation.ts`), the network and its bodies (`network.ts`),
 * obligations (`obligations.ts`), input (`input.ts`), declarations (`declare.ts`), contexts, pages and downloads
 * (`contexts.ts`), cookies and permissions (`storage.ts`), and captures (`capture.ts`). This module connects them.
 *
 * - **Facts** follow what CDP does: realms are created after commit, the initial `about:blank` realm survives into
 *   the first same-origin document, children of a replaced document end without a CDP event, and navigation
 *   outcomes are reported only on affirmative evidence.
 */
import type * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Browser from "../Browser.ts"
import * as BrowserCdp from "../cdp/Browser.ts"
import * as Runtime from "../cdp/Runtime.ts"
import * as Target from "../cdp/Target.ts"
import * as Protocol from "../protocol/Protocol.ts"
import type * as Transport from "../protocol/Transport.ts"
import * as VideoWriter from "../VideoWriter.ts"
import * as Adapter from "./adapter.ts"
import * as Kit from "./adapterKit.ts"
import * as Capture from "./cdpAdapter/capture.ts"
import * as Claims from "./cdpAdapter/claims.ts"
import * as Contexts from "./cdpAdapter/contexts.ts"
import * as Declare from "./cdpAdapter/declare.ts"
import * as Evaluation from "./cdpAdapter/evaluation.ts"
import * as Geometry from "./cdpAdapter/geometry.ts"
import * as Input from "./cdpAdapter/input.ts"
import * as Navigation from "./cdpAdapter/navigation.ts"
import * as Network from "./cdpAdapter/network.ts"
import * as Obligations from "./cdpAdapter/obligations.ts"
import * as Responses from "./cdpAdapter/responses.ts"
import * as State from "./cdpAdapter/state.ts"
import * as Storage from "./cdpAdapter/storage.ts"
import * as Targets from "./cdpAdapter/targets.ts"
import * as Tree from "./cdpAdapter/tree.ts"
import * as WebAuthn from "./cdpAdapter/webauthn.ts"
import * as CdpWire from "./cdpWire.ts"
import * as ContentCoding from "./contentCoding.ts"
import * as Declarations from "./declarations.ts"
import * as Launch from "./launch.ts"
import { mediaCapabilities } from "./mediaEmulation.ts"
import * as ProtocolClient from "./protocolClient.ts"

// ── Capabilities ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * The backend's capabilities, for a browser it connected to; the documentation tools read them too. `headless` is
 * read from the browser's user agent, `HeadlessChrome`: headless Chromium's product name no longer says so.
 */
export const capabilities = (
  info: Browser.Info,
  ownership: Adapter.ConnectOptions["ownership"],
  headless: boolean,
  videoWriter = false
) => {
  const evidence = `CDP adapter static profile, ${info.product}`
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
      entry("network.sizes.request", "unsupported", ["no proven native sent-byte counts"]),
      entry("browser.close", "supported"),
      entry("network.sizes.responseHeaders", "supported", [
        "unavailable over HTTP/2 and HTTP/3: Chromium counts their headers only as compressed frames"
      ]),
      entry("network.sizes.responseBody", "partial", [
        "unavailable for a content-coded body sent chunked or over HTTP/2 or HTTP/3: Chromium counts it only with its framing"
      ]),
      entry("network.sizes.encoded", "unsupported"),
      entry("network.sizes.decoded", "supported"),
      entry("network.bodyChunks", "partial", [
        "a page whose bodies a decoded subscription or a recording also keeps reads its body whole at the end"
      ]),
      entry("network.timing.redirect", "supported"),
      entry("network.timing", "partial", [
        "context-creation opt-in; bounded original-instance observations with live owners",
        "missing native phases remain unavailable; TLS timing is not exposed",
        "successful completion only; redirect end may be an observation bound"
      ]),
      entry("input.topLevelDesignMode", "supported"),
      entry("input.frameBoundaries", "partial", [
        "a frame in another process sees the pointer leave it; the page's documents see no leave as it enters one"
      ]),
      entry("userContexts", "supported"),
      entry("acceptInsecureCerts", "partial", [
        "per-page certificate override on each of the context's pages (dedicated workers inherit it); refused for a reclaimable context",
        "service-worker registration on untrusted HTTPS origins, service-worker fetches to untrusted HTTPS origins, and a shared worker's fetches to untrusted HTTPS origins its creating page hasn't already loaded fail because CDP has no per-worker or per-context certificate override"
      ]),
      entry("clientCertificates", "partial", [
        "a loopback proxy per context for HTTPS and WebSocket over TLS; not with proxy or a reclaimable context",
        "dedicated workers inherit the page's proxy-certificate override; service-worker registration on proxied HTTPS origins, service-worker HTTPS fetches, and a shared worker's fetches to HTTPS origins its creating page hasn't already loaded fail because CDP has no per-worker or per-context certificate override"
      ]),
      entry("userContexts.proxy", "supported", [
        "http, https and socks5 endpoints for HTTP, HTTPS and WebSocket destinations; .domain bypass matches subdomains only; loopback and link-local go through the proxy"
      ]),
      entry("userContexts.proxy.socks4", "unsupported", ["Chromium's SOCKS4 resolves names locally, not at the proxy"]),
      entry("userContexts.proxy.https", "supported", ["the proxy's certificate must be one the browser trusts"]),
      entry("userContexts.proxy.socksCredentials", "unsupported", ["the browser offers no SOCKS authentication"]),
      entry("userContexts.proxy.bypassSuffix", "supported"),
      entry("userContexts.proxy.credentials", "supported", [
        "proxy challenges only; one credential submission per request"
      ]),
      entry("boundingBox.frameTransforms", "supported"),
      entry("isolatedWorlds", "supported"),
      entry("pauseOnStart.frames", "supported"),
      entry("pauseOnStart.workers", "supported"),
      entry("input.keyboardLayout", "supported"),
      entry("input.mediaKeys", "supported"),
      entry("input.modifierSides", "supported"),
      entry("initScripts.workers", "supported", ["dedicated workers started after the script was declared"]),
      entry("initScripts.reusedWindow", "partial", [
        "a same-origin popup that keeps its opener, and a same-origin iframe whose window or document the page " +
        "reads while it is still blank, as through `contentWindow`, load their first document into the window of " +
        "their initial `about:blank` one, and " +
        "Chromium runs init scripts only in a new window, so a script runs once, in the blank document: what it put " +
        "on `window` carries over, but the loaded document gets no run of its own"
      ]),
      entry("network.serviceWorkers", "supported"),
      entry(
        "pauseOnStart.popups",
        ownership === "launched" ? "supported" : "unsupported",
        ownership === "launched"
          ? []
          : [
            "Chromium pauses popups only browser-wide, so an attached browser isn't asked to: it holds only those that can access their opener"
          ]
      ),
      entry("input.native", "supported"),
      entry("upload.folders", "supported", [
        "a launched browser's folder selects the files under it; an attached browser's is read as a file, `FileUnreadable`"
      ]),
      entry("webSocketRouting", "partial", ["explicit script consent; admission ceilings; main-world WebSocket only"]),
      entry("interception.request", "supported"),
      entry("interception.response", "supported"),
      entry("interception.auth", "supported"),
      entry("network.challenges", "partial", [
        "a document's challenge only: a fetch's or a subresource's still waits on Chromium's prompt, since asking about it would pause every request"
      ]),
      entry("bodies", "supported"),
      entry("console", "supported"),
      entry("console.arguments", "supported"),
      entry("console.source", "supported"),
      entry("console.scriptIds", "supported"),
      entry("console.frame", "supported"),
      entry("requests.cause", "supported"),
      entry("console.method", "partial", [
        "`console.timeLog` reads as `log`, since Chromium sends it as a plain message",
        "`console.countReset`, `timeLog`, and `timeEnd` of a counter or timer that doesn't exist read as `warn`, since " +
        "Chromium sends them as a warning",
        "`console.countReset` of a counter that exists writes no message, since Chromium sends none for it"
      ]),
      entry("prompts", "supported"),
      entry("prompts.kind", "supported"),
      entry("navigation.sameDocument", "supported"),
      entry("frames.readiness", "supported"),
      entry("navigation.referrer", "supported"),
      entry("navigation.referrerPolicy", "supported"),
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
      entry("network.responseBody.terminalRedirect", "supported"),
      entry("network.responseBody.textBytes", "supported"),
      entry("network.requestBody.redirects", "partial", ["earlier hops require complete event-carried data"]),
      entry("network.requestBody.absence", "supported", [
        "native hasPostData reports body presence; empty fallback reports are refused"
      ]),
      entry("network.requestBody.empty", "partial", [
        "requires complete event-carried bytes; empty fallback reports are refused"
      ]),
      entry("network.requestBody.multipart", "unsupported", [
        "multipart file completeness cannot be established from the native report"
      ]),
      entry("network.requestBody.bytes", "partial", [
        "requires scoped body collection; multipart fallback may omit files and is refused; empty fallback reports are refused; earlier hops require event-carried bytes"
      ]),
      entry("network.requestBody.text", "partial", [
        "requires a complete collected body; multipart and empty fallback reports are refused"
      ]),
      entry("network.failure", "supported"),
      entry("network.headersSent", "supported"),
      entry("input.touch", "supported"),
      entry("close.runBeforeUnload", "supported"),
      entry("fileChooser", "supported"),
      entry("fileChooser.detachedInput", "supported"),
      entry("upload.otherWindowInput", "supported"),
      entry("upload.replacedNode", "supported"),
      entry("downloads", "supported"),
      entry("downloads.progress", "supported"),
      entry("downloads.cancel", "supported"),
      entry("screenshot", "supported", [
        "clips inside the current viewport preserve its layout; offscreen and full-page captures can reflow content without the scrollbar"
      ]),
      entry(
        "pdf",
        headless ? "supported" : "unknown",
        headless ? [] : ["Chrome prints to PDF only when headless"]
      ),
      entry("evaluation.userActivation", "supported"),
      entry("input.insertText", "supported"),
      entry("input.pointerModifiers", "supported"),
      entry("input.fractionalPointer", "supported"),
      entry("input.sideButtons", "supported"),
      entry("hitTest.shadowHostBoxes", "supported"),
      entry("input.dragAndDrop", "supported", ["Strider catches the drag Chromium starts, and finishes it"]),
      entry("webSocketFrames", "supported"),
      entry("networkConnections", "supported"),
      entry("networkConnections.eventSource", "supported"),
      entry("networkConnections.script", "partial", Adapter.scriptConnectionLimitations),
      entry("workers.shared", "supported"),
      entry("workers.service", "supported"),
      entry("workers.evaluate", "supported"),
      entry("exceptions.kind", "supported"),
      entry("exceptions.location", "supported"),
      entry("exceptions.thrownValue", "partial", [
        "a script from another origin served without CORS, and a timer started by code that page.evaluate or " +
        "page.evaluateInMainWorld ran, have their exceptions sent without the thrown value, so a thrown value that " +
        "isn't an Error, such as a string, has a stack written from its frames"
      ]),
      entry("network.servedBy", "supported", [
        "a script or stylesheet reused from the memory cache within one document produces no request"
      ]),
      entry("cookies", "supported"),
      entry("permissions", "supported"),
      entry("permissions.anyOrigin", "supported"),
      entry("permissions.localNetwork", "supported", [
        "local-network-access grants local-network and loopback-network too, which Chromium checks a request to a private or loopback address against"
      ]),
      entry("interception.responseBody", "supported"),
      entry("interception.responseFulfill", "supported"),
      entry("interception.fulfillCharset", "supported"),
      entry("interception.fulfillSetCookie", "supported"),
      entry("interception.responseHeaders", "supported"),
      entry("interception.continueUrl", "supported"),
      entry("interception.abortReason", "supported"),
      entry("interception.redirects", "supported"),
      entry("emulation.viewport", "supported"),
      entry("emulation.viewport.mobile", "supported"),
      entry("emulation.viewport.deviceScaleFactor", "supported"),
      entry("emulation.userAgent", "supported"),
      entry("emulation.userAgent.sharedWorkers", "partial", [
        "a shared or service worker's navigator.userAgent is the browser's own; its requests send the emulated one"
      ]),
      entry("emulation.userAgent.dedicatedWorkerRequests", "supported"),
      entry("emulation.clientHints", "supported"),
      entry("emulation.locale", "supported"),
      entry("emulation.timezone", "supported"),
      entry("emulation.geolocation", "supported"),
      entry("emulation.geolocation.unavailable", "supported"),
      entry("emulation.media", "supported"),
      ...mediaCapabilities.map((name) => entry(name, "supported")),
      entry("emulation.network.offline", "supported"),
      entry("emulation.network.throttling", "supported"),
      entry("emulation.cpuSlowdown", "supported"),
      entry("emulation.javaScript", "supported"),
      entry("emulation.javaScript.disabled", "supported", ["a document already loaded keeps running its scripts"]),
      entry("emulation.extraHTTPHeaders", "supported"),
      entry("emulation.serviceWorkers", "supported", [
        "a document already loaded can still register until it navigates"
      ]),
      entry("emulation.serviceWorkers.existing", "supported"),
      entry("emulation.touch", "supported", ["touch event handlers appear at the next document"]),
      entry("emulation.focus", "supported"),
      entry("bypassCSP", "supported"),
      entry("screenshot.crossSiteFrames", "partial", [
        "a frame from another site draws in a renderer process of its own, and a capture shows the frame it last drew, which may not have the capture's masks, style or hidden caret yet"
      ]),
      entry("screenshot.cssScale", "supported"),
      entry("screenshot.clipScale", "supported"),
      entry("screenshot.omitBackground", "supported"),
      entry("pdf.headerFooter", "supported"),
      entry("pdf.preferCssPageSize", "supported"),
      entry("pdf.tagged", "supported"),
      entry("pdf.outline", "supported"),
      entry("cookies.partitioned", "supported"),
      entry("cookies.partitioned.reported", "supported"),
      entry("cookies.partitioned.crossSiteAncestor", "supported"),
      entry("cookies.nameless", "supported"),
      entry("snapshot.clickListeners", "unsupported", [
        "Strider doesn't read them yet: it would take a command per element"
      ]),
      entry("capability.virtualAuthenticator", "supported", [
        "Native Chromium WebAuthn, one scoped authenticator per page; credential copies keep separate counters"
      ]),
      entry("capability.axTree", "supported"),
      entry("capability.screencast", "supported"),
      entry("capability.overlay", "supported", ["drawn in the page, so screenshots show it too"]),
      entry(
        "capability.video",
        videoWriter ? "supported" : "unsupported",
        videoWriter ? [] : ["Chromium video requires a VideoWriter service"]
      )
    ]
  })
}

// ── The fold ──────────────────────────────────────────────────────────────────────────────────────────────

/** Every event the fold handles, each with its handler. */
const handlers = Kit.handlers<State.Event>()
Targets.register(handlers)
Navigation.register(handlers)
Evaluation.register(handlers)
Network.register(handlers)
Obligations.register(handlers)
Input.register(handlers)
Contexts.register(handlers)
handlers.on(Runtime.bindingCalled, (params, event) => {
  Targets.bindingCalled(params, event)
  Input.bindingCalled(params, event)
})

const fold = (state: State.State): ProtocolClient.Fold => ({
  events: handlers.events,
  eventScopes: Network.eventScopes(state),
  apply: (session, method, params, received) =>
    Effect.suspend(() => {
      const listened = state.listenerSessions.get(session)
      if (listened !== undefined) {
        Network.listenerReported(state, listened.targetId, method, params, received)
        return state.buffer.flush
      }
      // A side session reports its target's events a second time; only a body mirror's stored bodies are read
      if (state.sideSessions.has(session)) return Effect.void
      const target = session.key === undefined ? undefined : state.targets.get(session)
      const event = target === undefined ? State.dispatchContext(state, undefined) : target.event
      event.received = received
      event.handlers.apply(method, params, event)
      for (const guard of state.captures) {
        const document = state.navigables.get(guard.page)?.document
        if (document !== undefined && document.id !== guard.document) guard.replaced(document.id, received)
      }
      return state.buffer.flush
    }),
  lost: (session) =>
    Effect.suspend(() => {
      if (state.sideSessions.has(session)) return Effect.void
      Targets.lost(state, session)
      return state.buffer.flush
    }),
  ended: (session, reason) =>
    Effect.suspend(() => {
      const listened = state.listenerSessions.get(session)
      if (listened !== undefined) {
        state.listenerSessions.delete(session)
        state.listenedWorkers.delete(listened.targetId)
      }
      // A restored iframe's idle session says by ending that its page was left again (`Targets.ended`)
      if (state.sideSessions.delete(session) && !state.idleSessions.has(session)) {
        for (const target of state.targets.values()) {
          if (target.bodyMirror === session) {
            target.bodyMirror = undefined
            target.mirrorAttach = undefined
          }
        }
        return Effect.void
      }
      if (session.key === undefined) {
        // No popup attaches after the connection, so none can name a crashed page
        state.crashedTargets.clear()
        for (const context of state.contexts.values()) context.proxy = undefined
        for (const target of state.targets.values()) {
          target.proxyAuth?.clear()
          target.unroutedAuthPauses?.clear()
        }
      }
      Targets.ended(state, session, reason)
      return state.buffer.flush
    })
})

// ── Connecting ────────────────────────────────────────────────────────────────────────────────────────────

type LaunchOptions = Adapter.ConnectOptions & {
  readonly exited?: Effect.Effect<unknown, unknown> | undefined
  readonly launched?: Launch.Launched | undefined
  /** Internal timer seam, passed to the protocol client (`ProtocolClient.Options`). */
  readonly replyClock?: Clock.Clock | undefined
}

/**
 * Connects the CDP adapter over a transport. The connection lives as long as the scope.
 *
 * For a launched browser, a lost connection during the handshake waits up to the launch deadline for a confirmed
 * exit. A confirmed exit fails with `ProcessExited` and includes the exit code and stderr. If no exit is confirmed
 * by the deadline, the failure is `ConnectionFailed`. A launched browser's command unanswered at its operation's
 * deadline fails with the operation's `Timeout`, naming it (`Launch.byCommandDeadline`). Attached connections and
 * other handshake errors fail with `ConnectionFailed` immediately. When `options.exited` is omitted, the launched
 * process supplies it for graceful close.
 */
export const connect = Effect.fnUntraced(
  function*(
    transport: Transport.Transport,
    options: LaunchOptions
  ) {
    const cleanupScope = yield* Effect.scope
    const buffer = yield* Kit.makeFactBuffer(options.sink)
    let state!: State.State
    let root!: ProtocolClient.Session
    let connected = false
    const launched = options.ownership === "launched" ? options.launched : undefined
    const client = yield* ProtocolClient.make(transport, CdpWire.wire, {
      replyClock: options.replyClock,
      beforeRemoteLoss: launched === undefined ?
        undefined :
        () => connected ? Launch.observeDisconnect(state, Launch.disconnectReason(launched.handle)) : Effect.void,
      fold: (control) => {
        buffer.connect(control)
        state = State.make({
          handlers,
          cleanupScope,
          connect: options,
          ids: Kit.makeIds(),
          buffer,
          control,
          root: () => root,
          release: Responses.release,
          forgetting: Network.forgetting
        })
        return fold(state)
      }
    })
    // Register before adapter cleanup, but enable only after the handshake succeeds.
    // The protocol client and transport must remain alive until the owned process exits.
    const exited = options.exited ?? options.launched?.handle.exitCode
    if (options.ownership === "launched" && exited !== undefined) {
      yield* Effect.addFinalizer(() =>
        connected
          ? Launch.closeGracefully("Chromium.close", BrowserCdp.close().pipe(Protocol.on(client.root)), exited)
          : Effect.void
      )
    }
    root = client.root
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        state.crashedTargets.clear()
        for (const context of state.contexts.values()) context.proxy = undefined
        for (const target of state.targets.values()) {
          target.proxyAuth?.clear()
          target.unroutedAuthPauses?.clear()
        }
      })
    )
    const failConnect = (error: Protocol.ProtocolError) => Launch.handshakeFailed(error, "", options.launched)
    const handshake = Effect.gen(function*() {
      const version = yield* BrowserCdp.getVersion().pipe(
        Protocol.on(root),
        Effect.catch(failConnect)
      )
      state.popupWindowFrame = Declare.popupWindowFrameFor(version.userAgent)
      // The browser's own system, which an attached one may not share with this process
      state.macOS = version.userAgent.includes("Macintosh")
      const info = new Browser.Info({
        product: version.product,
        version: version.product.split("/")[1] ?? version.product,
        protocol: "cdp",
        revision: version.protocolVersion
      })
      const contextIds = yield* Target.getBrowserContexts().pipe(Protocol.on(root), Effect.option)
      const defaultEntry = new State.ContextEntry(
        state.defaultContext,
        Option.isSome(contextIds) ? contextIds.value.defaultBrowserContextId : undefined,
        true
      )
      // Each of its pages gets the certificate override, which ends with the connection, as a launched browser does
      if (options.acceptInsecureCerts === true) defaultEntry.ignoreCertificateErrors = true
      // The launch's proxy is the browser's, whose challenges the default context's pages answer
      defaultEntry.proxy = options.proxy
      state.launchProxy = options.proxy !== undefined
      if (options.ownership === "launched") yield* state.setupWait.connecting
      state.contexts.set(state.defaultContext, defaultEntry)
      if (defaultEntry.browserContextId !== undefined) {
        state.contextsByCdp.set(defaultEntry.browserContextId, defaultEntry)
      }
      yield* buffer.run(() => {
        buffer.emit({ _tag: "UserContextAdded", context: state.defaultContext, isDefault: true })
        // The contexts the browser already has, empty ones too: no event announces them
        if (Option.isSome(contextIds) && defaultEntry.browserContextId !== undefined) {
          for (const id of contextIds.value.browserContextIds) {
            if (id !== defaultEntry.browserContextId) Tree.contextFor(state, id)
          }
        }
      })
      yield* Declare.applyDownloads(state, defaultEntry).pipe(Effect.ignore)
      // The native targets of released service workers, cached dedicated workers, and cached iframes can outlive their
      // sessions. It names the workers and iframes the browser already has before any page is attached
      // (`pendingWorkers.ts`).
      yield* Target.setDiscoverTargets({
        discover: true,
        filter: [{ type: "service_worker" }, { type: "worker" }, { type: "iframe" }, { exclude: true }]
      })
        .pipe(
          Protocol.on(root),
          Effect.catch(failConnect)
        )
      yield* Target.setAutoAttach({
        autoAttach: true,
        waitForDebuggerOnStart: options.ownership === "launched",
        flatten: true,
        filter: [
          { type: "page" },
          { type: "service_worker" },
          { type: "shared_worker" },
          { exclude: true }
        ]
      }).pipe(
        Protocol.on(root),
        // Recorded as the reader receives the reply, before it folds any attach received after it, which the fiber
        // that sent the command can't see in order
        Effect.provideService(ProtocolClient.ReplyReceived, (sequence) => {
          state.autoAttachReplied = sequence
        }),
        Effect.catch(failConnect)
      )
      // Targets that existed before are attached by now; from here on, new pages were created
      yield* root.drainObserved
      // A page whose renderer is gone, as one that crashed before, ends as soon as the browser says so, and isn't
      // listed (`snapshot` in cdpAdapter/targets.ts)
      yield* Effect.forEach(state.pages.values(), (page) => Deferred.await(page.rendererChecked), { discard: true })
      state.attachedAtConnect = false
      // A worker is listed once its first sync is done; a connection lists the workers the browser already has.
      // Each sync ends with its replies, or with the worker's end; a failed one ends the worker.
      yield* Effect.forEach(state.connectWorkers.splice(0), (session) => state.control.settled(session), {
        concurrency: "unbounded",
        discard: true
      })
      state.setupWait.connected()
      return { info, version }
    })
    const connecting = options.launched === undefined
      ? handshake
      : Launch.duringHandshake(options.launched, "The browser exited during the CDP handshake", handshake)
    const { info, version } = yield* (options.ownership === "launched"
      ? Launch.byCommandDeadline(connecting)
      : connecting)
    const writer = yield* Effect.serviceOption(VideoWriter.VideoWriter)
    const capabilitySet = yield* SubscriptionRef.make(
      capabilities(info, options.ownership, version.userAgent.includes("HeadlessChrome"), Option.isSome(writer))
    )

    connected = true
    return {
      ownership: options.ownership,
      claims: options.browserIdentity === undefined || options.claimClient === undefined
        ? undefined
        : Claims.make(state, options.browserIdentity, options.claimClient),
      info,
      capabilities: capabilitySet,
      pauseScope: options.ownership === "launched" ? "browser" : "related",
      continueKeepsCookie: false,
      defaultFocus: "emulated",
      closing: Kit.closing(state),
      closeBrowser: () =>
        Kit.closeBrowser(
          state,
          BrowserCdp.close().pipe(Protocol.on(client.root)),
          options.ownership === "launched" && exited !== undefined ? exited : client.closed
        ),
      // `Page.documentOpened`
      reportsDocumentOpen: true,
      answersUnderDialog: false,
      writesJpeg: true,
      defaultContext: state.defaultContext,
      closed: client.closed,
      processEnd: launched === undefined ? undefined : () => state.processEnd,
      createUserContext: (options) => Contexts.createUserContext(state, options),
      removeUserContext: (id) => Contexts.removeUserContext(state, id),
      createPage: (id) => Contexts.createPage(state, id),
      closePage: (id, options) => Contexts.closePage(state, id, options),
      viewportSize: (id) =>
        Effect.map(State.pageOf(state, id), (page) => Declarations.viewportSize(state.registry, State.placement(page))),
      activatePage: (id) => Contexts.activatePage(state, id),
      collectGarbage: (id) => Contexts.collectGarbage(state, id),
      navigate: (id, url, options) => Navigation.navigate(state, id, url, options),
      reload: (id, options) => Navigation.reload(state, id, options),
      traverse: (id, delta, options) => Navigation.traverse(state, id, delta, options),
      restored: (document) => Navigation.restored(state, document),
      realm: (document, world) => Evaluation.realm(state, document, world),
      worldHeld: (document, world) => Evaluation.worldHeld(state, document, world),
      settled: (id) => Evaluation.settled(state, id),
      // A page is listed as it attaches, before it is sent any script, so no page Chromium hasn't listed has one
      announced: () => Effect.void,
      evaluate: (realm, call) => Evaluation.evaluate(state, realm, call),
      releaseHandles: (list) => Evaluation.releaseHandles(state, list),
      textInsertion: "native",
      guardVerdicts: Input.guardBinding,
      dispatchInput: (page, events, frame, lands, guarded) =>
        Input.dispatchInput(state, page, events, frame, lands, guarded),
      contentFrame: (node) => Input.contentFrame(state, node),
      focusedElement: (document, world) => Input.focusedElement(state, document, world),
      releaseNodes: () => Effect.void,
      geometry: (node, kind) => Geometry.read(state, node, kind),
      setInputFiles: (node, files) => Input.setInputFiles(state, node, files),
      resolve: (obligation, decision) => Obligations.resolve(state, obligation, decision),
      pausedRequestBody: (obligation) => Obligations.pausedRequestBody(state, obligation),
      pausedResponseBody: (obligation) => Obligations.pausedResponseBody(state, obligation),
      continuedResponseBody: (obligation, decision) => Obligations.continuedResponseBody(state, obligation, decision),
      closingPages: (wait) => {
        state.closingWait = wait
      },
      declare: (scope, declaration) =>
        // A cached iframe left alone may now have something to keep
        Declare.declare(state, scope, declaration).pipe(Effect.tap(() => Targets.attachCached(state))),
      captureGuard: { run: (page, effect) => Capture.guard(state, page, effect) },
      screenshot: (page, options) => Capture.screenshot(state, page, options),
      pdf: (page, options) => Capture.pdf(state, page, options),
      pdfStream: (page, options) => Capture.pdfStream(state, page, options),
      accessibilityTree: (page) => Capture.accessibilityTree(state, page),
      screencast: (page) => Capture.screencast(state, page),
      video: (page, options) => Capture.video(state, page, options, writer),
      createAuthenticator: (page) => WebAuthn.create(state, page),
      releaseAuthenticator: (ref) => WebAuthn.release(state, ref),
      authenticatorCredentials: (ref) => WebAuthn.credentials(state, ref),
      updateAuthenticator: (ref, update) => WebAuthn.update(state, ref, update),
      cookies: (context) => Storage.cookies(state, context),
      setCookies: (context, list) => Storage.setCookies(state, context, list),
      deleteCookies: (context, list) => Storage.setCookies(state, context, Adapter.expired(list)),
      clearCookies: (context) => Storage.clearCookies(state, context),
      permissionNames: Storage.permissionNames,
      fulfilledContent: (fulfillment) => Option.some(ContentCoding.contentOf(fulfillment)),
      grantPermissions: (context, origin, permissions, setting) =>
        Storage.grantPermissions(state, context, origin, permissions, setting),
      resetPermissions: (context) => Storage.resetPermissions(state, context),
      responseBody: (hop) => Network.responseBody(state, hop),
      responseBodyChunks: (hop) => Network.responseBodyChunks(state, hop),
      captureRequestBody: (request, limit) => Network.captureRequestBody(state, request, limit),
      requestBody: (hop) => Network.requestBody(state, hop),
      downloadPath: (download) => Contexts.downloadPath(state, download),
      cancelDownload: (download) => Contexts.cancelDownload(state, download)
    } satisfies Adapter.AdapterConnection
  }
) as Launch.Connect<LaunchOptions>
