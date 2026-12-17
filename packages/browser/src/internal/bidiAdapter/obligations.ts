/**
 * Obligations on BiDi: paused requests, prompts and file choosers, and the decisions that resolve them.
 * Intercepts are compiled to BiDi URL patterns that cover each glob, and the glob itself is checked here: a
 * paused request no registration matches continues at once. BiDi can't scope an intercept to a user context, so
 * one scoped to a user context intercepts browser-wide and filters here too.
 */
import * as Effect from "effect/Effect"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Input from "../../bidi-protocol/Input.ts"
import * as Network from "../../bidi-protocol/Network.ts"
import * as NetworkRequest from "../../NetworkRequest.ts"
import type * as NetworkResponse from "../../NetworkResponse.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Declarations from "../declarations.ts"
import * as Urls from "../urls.ts"
import * as Carry from "./carry.ts"
import { bidiHeaders, bytesOf, bytesText, headersOf, originOf, resourceType } from "./mapping.ts"
import {
  type Event,
  hasCredentialTarget,
  type HeldChallenge,
  navigableOf,
  networkContextOf,
  type ObligationEntry,
  originCredentialTarget,
  type Phase,
  placement,
  proxyCredentialTarget,
  rememberCredentialTarget,
  rememberUrlCredentials,
  type RequestEntry,
  settleChallenge,
  type State
} from "./state.ts"
import * as Windows from "./windows.ts"

// ── Paused requests ───────────────────────────────────────────────────────────────────────────────────────

export const requestSnapshot = (
  params: { readonly request: Network.RequestData },
  request: RequestEntry
) =>
  new NetworkRequest.NetworkRequest({
    hop: request.hop,
    method: Kit.methodOf(params.request.method),
    url: Urls.reported(params.request.url),
    headers: headersOf(params.request.headers),
    resourceType: resourceType(params.request),
    initiator: request.navigable === undefined
      ? { _tag: "Unattributed" }
      : {
        _tag: "Document",
        navigable: request.navigable.id,
        navigation: Option.fromUndefinedOr(request.navigation?.id)
      },
    cause: request.cause,
    at: Adapter.now()
  })

/**
 * Bounds a held 401 or 407 when Firefox cannot already hold cached credentials for its target: Firefox emits
 * `authRequired` in the same task as `responseStarted`, so once a `browsingContext.getTree` round trip replies with
 * neither `authRequired` nor a retry for this exact challenge, Firefox will not authenticate it and the held facts
 * are emitted.
 */
export const probeChallenge = (
  state: State,
  request: RequestEntry,
  challenge: HeldChallenge
): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (request.challenge !== challenge || challenge.authRequired) return Effect.void
    return state.send(
      BrowsingContext.getTree({
        ...(request.navigable !== undefined ? { root: request.navigable.bidi } : {}),
        maxDepth: 0
      })
    ).pipe(
      Effect.ignore,
      Effect.andThen(state.buffer.run(() => {
        if (request.challenge === challenge && !challenge.authRequired) {
          settleChallenge(state, request)
        }
      }))
    )
  })

/** Continues a paused request as if nothing had paused it. */
export const continued = (state: State, phase: Phase, request: Network.Request, authSource?: "server" | "proxy") =>
  phase === "auth"
    ? state.send(Network.continueWithAuth({ request, action: authSource === undefined ? "cancel" : "default" }))
    : phase === "response"
    ? state.send(Network.continueResponse({ request }))
    : state.send(Network.continueRequest({ request }))

/**
 * A blocked request becomes an obligation if a registration's glob matches it; otherwise it continues, after the
 * fold, never on it.
 */
export const pause = (
  state: State,
  params: {
    readonly request: Network.RequestData
    readonly context: string | null
    readonly userContext?: string | null | undefined
    readonly navigation: string | null
    readonly intercepts?: ReadonlyArray<string> | undefined
  },
  phase: Phase,
  request: NetworkRequest.NetworkRequest,
  response: Option.Option<NetworkResponse.NetworkResponse>,
  challenge?: Network.AuthChallenge,
  authSource?: "server" | "proxy",
  authTarget?: string
) => {
  const navigable = navigableOf(state, params.context)
  const where = navigable === undefined ? undefined : placement(navigable)
  const entry = state.requests.get(params.request.request)
  const context = networkContextOf(state, params, entry)
  const wanted = [...state.intercepts.values()].some((intercept) =>
    (params.intercepts ?? []).includes(intercept.bidi) && intercept.phases.includes(phase) &&
    (where === undefined
      ? intercept.scope._tag === "Browser"
      : Declarations.covers(intercept.scope, where)) &&
    (intercept.globs.length === 0 || intercept.globs.some((glob) => glob.test(params.request.url)))
  )
  // A later hop of a chain whose headers a continue changed carries the change, applied to the headers the browser
  // gives this hop
  const carried = phase === "request" ? state.carried.get(params.request.request)?.change : undefined
  if (!wanted) {
    // Going on unanswered gives no credentials of Strider's, so a challenge's response is the hop's; letting Firefox
    // fall back to its default prompt (`action: "default"`) can still fill its auth cache for later requests.
    if (phase === "auth") {
      settleChallenge(state, entry)
      if (authSource !== undefined) rememberCredentialTarget(state, context, authTarget)
    }
    const resume = carried === undefined
      ? continued(state, phase, params.request.request, authSource)
      : state.send(Network.continueRequest({
        request: params.request.request,
        headers: bidiHeaders(Kit.applyHeaderChange(carried, headersOf(params.request.headers)))
      }))
    const held = phase === "response" ? entry?.challenge : undefined
    state.buffer.later(
      held !== undefined && !hasCredentialTarget(state, context, held.target)
        ? Effect.andThen(resume, probeChallenge(state, entry!, held))
        : resume
    )
    return
  }
  const obligation = state.ids.obligation()
  state.obligations.set(obligation, {
    _tag: "PausedRequest",
    id: obligation,
    request: params.request.request,
    phase,
    headers: params.request.headers,
    carried,
    url: params.request.url,
    navigation: params.navigation !== null,
    context,
    ...(authTarget === undefined ? {} : { authTarget })
  })
  state.buffer.emit({
    _tag: "ObligationOpened",
    obligation,
    subject: {
      _tag: "PausedRequest",
      request: carried === undefined ? request : new NetworkRequest.NetworkRequest({
        ...request,
        headers: Headers.fromInput(Kit.applyHeaderChange(carried, headersOf(params.request.headers)))
      }),
      phase,
      response,
      authSource,
      challenge: challenge === undefined
        ? Option.none()
        : Option.some({ origin: originOf(params.request.url), scheme: challenge.scheme, realm: challenge.realm })
    }
  })
}

/** The first challenge's scheme and realm, as BiDi normally reports them. */
export const websiteChallenge = (header: string): Network.AuthChallenge | undefined => {
  const first = /^[ \t]*([!#$%&'*+.^_`|~0-9A-Za-z-]+)(?:[ \t]+|$)/.exec(header)
  if (first === null) return undefined
  const parameter =
    /[ \t]*([!#$%&'*+.^_`|~0-9A-Za-z-]+)[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+.^_`|~0-9A-Za-z-]+))[ \t]*(?:,|$)/y
  parameter.lastIndex = first[0].length
  let realm = ""
  let value: RegExpExecArray | null
  while ((value = parameter.exec(header)) !== null) {
    if (value[1]!.toLowerCase() === "realm") realm = value[2]?.replace(/\\(.)/g, "$1") ?? value[3] ?? ""
  }
  return { scheme: first[1]!, realm }
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Network.authRequired, (params, { state }) => {
      const request = state.requests.get(params.request.request)
      if (request === undefined) return
      if (request.challenge !== undefined) request.challenge.authRequired = true
      const context = networkContextOf(state, params, request)
      const proxyHeader = params.response.headers.find((header) => header.name.toLowerCase() === "proxy-authenticate")
      const website = params.response.headers.find((header) => header.name.toLowerCase() === "www-authenticate")
      const proxyChallenge = proxyHeader === undefined ? undefined : websiteChallenge(bytesText(proxyHeader.value))
      // Neither header identifies its sender by itself. A fresh 401 is a website challenge; a 407
      // with conflicting headers is ambiguous even when Firefox reports challenge metadata for it.
      // Firefox's stale 407 is usable only after this request's proxy attempt, with no proxy header
      // and an explicitly empty challenge list. Otherwise automatic credentials fail closed.
      const source = params.response.status === 401 && website !== undefined
        ? "server"
        : params.response.status === 407 && proxyHeader !== undefined && website === undefined &&
            proxyChallenge !== undefined && params.response.authChallenges?.some((challenge) =>
              challenge.scheme.toLowerCase() === proxyChallenge.scheme.toLowerCase() &&
              challenge.realm === proxyChallenge.realm
            )
        ? "proxy"
        : params.response.status === 407 && proxyHeader === undefined && website !== undefined &&
            params.response.authChallenges?.length === 0 && context?.proxyAttempts?.has(params.request.request) === true
        ? "server"
        : undefined
      const authTarget = source === "proxy"
        ? proxyCredentialTarget(context)
        : source === "server"
        ? originCredentialTarget(params.request.url)
        : request.challenge?.target ??
          (params.response.status === 407 ? proxyCredentialTarget(context) : originCredentialTarget(params.request.url))
      // The browser answers a challenge nothing blocks, with no credentials of Strider's; its default prompt can still
      // cache credentials for later requests.
      if (!params.isBlocked) {
        settleChallenge(state, request)
        rememberCredentialTarget(state, context, authTarget)
        return
      }
      if (source === "proxy" && context?.proxy?.credentials !== undefined) {
        const attempted = context.proxyAttempts?.has(params.request.request) === true
        context.proxyAttempts ??= new Set()
        context.proxyAttempts.add(params.request.request)
        if (attempted) settleChallenge(state, request)
        else rememberCredentialTarget(state, context, authTarget)
        state.buffer.later(state.send(Network.continueWithAuth({
          request: params.request.request,
          ...(attempted
            ? { action: "cancel" as const }
            : {
              action: "provideCredentials" as const,
              credentials: { type: "password" as const, ...context.proxy.credentials }
            })
        })))
        return
      }
      // Firefox can retain a proxy's 407 and omit authChallenges when the origin then sends a 401.
      // The current WWW-Authenticate header still supplies the website's challenge.
      const challenge = context?.proxy?.credentials !== undefined && website !== undefined
        ? websiteChallenge(bytesText(website.value))
        : params.response.authChallenges?.[0]
      pause(
        state,
        params,
        "auth",
        requestSnapshot(params, request),
        Option.none(),
        challenge,
        source,
        authTarget
      )
    })
    .on(BrowsingContext.userPromptOpened, (params, { state }) => {
      const navigable = navigableOf(state, params.context)
      if (navigable === undefined) {
        return
      }
      const prompt = state.ids.prompt()
      const obligation = state.ids.obligation()
      state.obligations.set(obligation, {
        _tag: "Prompt",
        id: obligation,
        prompt,
        context: params.context,
        beforeUnload: params.type === "beforeunload"
      })
      state.buffer.emit({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "Prompt",
          prompt,
          page: navigable.page.id,
          kind: params.type === "beforeunload"
            ? "beforeunload"
            : params.type === "alert"
            ? "alert"
            : params.type === "confirm"
            ? "confirm"
            : "prompt",
          message: params.message,
          defaultValue: params.defaultValue ?? ""
        }
      })
    })
    .on(BrowsingContext.userPromptClosed, (params, { state }) => {
      for (const [id, obligation] of state.obligations) {
        if (obligation._tag !== "Prompt" || obligation.context !== params.context) {
          continue
        }
        state.obligations.delete(id)
        // A refused beforeunload prompt keeps the page open, so a later end isn't the close's
        if (obligation.beforeUnload && !params.accepted) {
          const navigable = navigableOf(state, params.context)
          if (navigable !== undefined) {
            navigable.page.closeRequested = undefined
          }
          // The blank tab the close added to keep its window goes again, leaving the page alone there
          const blank = Windows.refused(state, params.context)
          if (blank !== undefined) {
            state.buffer.later(Windows.close(state, blank))
          }
        }
        state.buffer.emit({
          _tag: "PromptClosed",
          prompt: obligation.prompt,
          outcome: params.accepted
            ? { _tag: "Accepted", text: Option.fromUndefinedOr(params.userText) }
            : { _tag: "Dismissed" }
        })
        state.buffer.emit({
          _tag: "ObligationEnded",
          obligation: id,
          reason: "resolved",
          evidence: "bidi:browsingContext.userPromptClosed"
        })
        return
      }
    })
    .on(Input.fileDialogOpened, (params, { state }) => {
      const navigable = navigableOf(state, params.context)
      if (navigable === undefined) {
        return
      }
      const obligation = state.ids.obligation()
      const element = params.element?.sharedId
      state.obligations.set(obligation, { _tag: "FileChooser", id: obligation, context: params.context, element })
      state.buffer.emit({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "FileChooser",
          navigable: navigable.id,
          multiple: params.multiple,
          element: element === undefined || navigable.document === undefined
            ? Option.none()
            : Option.some({ document: navigable.document.id, binding: element })
        }
      })
    })

// ── Operations ────────────────────────────────────────────────────────────────────────────────────────────

const obligationOf = (state: State, id: Adapter.ObligationId) =>
  Kit.lookup(state.ids, state.obligations, id, () => Kit.ended({ _tag: "Obligation", id }))

/** What Firefox can send on to a new URL. */
export const continueUrlLimit =
  "Firefox sends only a navigation on to a new URL with the same scheme and host; it aborts any other request in " +
  "the page, and a navigation to another site crashes the page"

/**
 * Why Firefox can't send a paused request on to `url`, if it can't. Firefox redirects it within the browser: a
 * subresource then fails in the page however the server answers, and a navigation to another site crashes the page
 * or frame, so only a navigation that stays on its scheme and host, which a site is never narrower than, goes.
 */
const continueUrlRefusal = (
  obligation: Extract<ObligationEntry, { _tag: "PausedRequest" }>,
  url: string
): string | undefined => {
  if (!obligation.navigation) return "Firefox aborts a request other than a navigation it sends on to a new URL"
  const from = URL.parse(obligation.url)
  const to = URL.parse(url)
  return from !== null && to !== null && from.protocol === to.protocol && from.hostname === to.hostname
    ? undefined
    : "Firefox crashes the page when it sends a navigation on to another scheme or host"
}

const refused = (method: string) =>
  Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method }) }))

/** The command a decision on a paused request sends. */
const decide = (
  state: State,
  obligation: Extract<ObligationEntry, { _tag: "PausedRequest" }>,
  decision: Adapter.Decision
): Effect.Effect<unknown, Protocol.ProtocolError> => {
  const request = obligation.request
  switch (decision._tag) {
    case "Continue": {
      const overrides = Option.getOrUndefined(decision.overrides)
      if (obligation.phase === "response") {
        return state.send(Network.continueResponse({
          request,
          ...(overrides?.headers === undefined ? {} : { headers: bidiHeaders(overrides.headers) })
        }))
      }
      // The route saw the hop with the change it carries, so new headers include it; without them, it still goes
      const given = overrides?.headers ??
        (obligation.carried === undefined
          ? undefined
          : Kit.applyHeaderChange(obligation.carried, headersOf(obligation.headers)))
      // Firefox replaces every header with the ones given, so a header-only change keeps the request's
      // Content-Length, which the decision leaves out; with a new body, it keeps the old one, which breaks the request
      const length = <H extends { readonly name: string }>(headers: ReadonlyArray<H>) =>
        headers.filter((header) => header.name.toLowerCase() === "content-length")
      const headers = overrides?.body === undefined
        ? given === undefined ? undefined : (() => {
          const sent = bidiHeaders(given)
          return length(sent).length > 0 ? sent : [...sent, ...length(obligation.headers)]
        })()
        : [
          ...(given === undefined ? obligation.headers : bidiHeaders(given)).filter((
            header
          ) => header.name.toLowerCase() !== "content-length"),
          { name: "content-length", value: { type: "string", value: String(overrides.body.length) } } as const
        ]
      const send = state.send(Network.continueRequest({
        request,
        ...(overrides?.url === undefined ? {} : { url: overrides.url }),
        ...(overrides?.method === undefined ? {} : { method: overrides.method }),
        ...(headers === undefined ? {} : { headers }),
        ...(overrides?.body === undefined ? {} : { body: { type: "base64", value: Kit.encodeBase64(overrides.body) } })
      }))
      // A route's change is measured against the headers it saw, the carried change already applied
      const seen = obligation.carried === undefined
        ? headersOf(obligation.headers)
        : Kit.applyHeaderChange(obligation.carried, headersOf(obligation.headers))
      const change = given === undefined
        ? undefined
        : Kit.composeHeaderChanges(obligation.carried, Kit.headerChange(given, seen))
      return change === undefined
        ? send
        : Carry.carry(state, request, change, state.requests.get(request)?.navigable?.page.bidi).pipe(
          Effect.andThen(send)
        )
    }
    case "ContinueResponse":
      return state.send(Network.continueResponse({
        request,
        ...(Option.isSome(decision.status) ? { statusCode: decision.status.value } : {}),
        ...(Option.isSome(decision.headers) ? { headers: bidiHeaders(decision.headers.value) } : {})
      }))
    case "Fulfill": {
      // Firefox has no fulfill at the response phase, and leaves a refused one paused
      if (obligation.phase === "response") return refused("interception.responseFulfill")
      // Firefox reports what a route made as an ordinary response
      const entry = state.requests.get(obligation.request)
      if (entry !== undefined) entry.fulfilled = true
      return state.send(Network.provideResponse({
        request,
        statusCode: decision.status,
        headers: bidiHeaders(decision.headers),
        body: { type: "base64", value: Kit.encodeBase64(decision.body) }
      }))
    }
    case "Fail":
      // WebDriver BiDi has one failure for every reason
      return decision.error === "failed"
        ? state.send(Network.failRequest({ request }))
        : refused("interception.abortReason")
    case "ProvideCredentials": {
      if (decision.once === true) {
        const entry = state.requests.get(request)
        if (entry === undefined || entry.credentialsAttempted === true) {
          return state.send(Network.continueWithAuth({ request, action: "cancel" }))
        }
        entry.credentialsAttempted = true
      }
      return state.send(Network.continueWithAuth({
        request,
        action: "provideCredentials",
        credentials: { type: "password", username: decision.username, password: Redacted.make(decision.password) }
      }))
    }
    case "DefaultAuth":
    case "CancelAuth":
      return state.send(Network.continueWithAuth({
        request,
        action: decision._tag === "DefaultAuth" ? "default" : "cancel"
      }))
    default:
      return refused(`resolve ${decision._tag}`)
  }
}

export const resolve = Effect.fnUntraced(function*(state: State, id: Adapter.ObligationId, decision: Adapter.Decision) {
  const obligation = yield* obligationOf(state, id)
  switch (obligation._tag) {
    case "PausedRequest": {
      const url = decision._tag === "Continue" && obligation.phase === "request"
        ? Option.getOrUndefined(decision.overrides)?.url
        : undefined
      const limit = url === undefined ? undefined : continueUrlRefusal(obligation, url)
      if (limit !== undefined) return yield* Effect.fail(Kit.unsupported("interception.continueUrl", limit))
      const entry = state.requests.get(obligation.request)
      if (url !== undefined) rememberUrlCredentials(state, obligation.context, url)
      // Only credentials sent make Firefox send the request again; any other answer leaves the challenge the response
      const credentials = decision._tag === "ProvideCredentials" &&
        (decision.once !== true || (entry !== undefined && entry.credentialsAttempted !== true))
      if (obligation.phase === "auth" && !credentials) yield* state.buffer.run(() => settleChallenge(state, entry))
      if (obligation.phase === "auth" && (credentials || decision._tag === "DefaultAuth")) {
        rememberCredentialTarget(state, obligation.context, obligation.authTarget)
      }
      yield* Kit.protocol(decide(state, obligation, decision))
      if (
        obligation.phase === "response" &&
        (decision._tag === "Continue" || decision._tag === "ContinueResponse") &&
        entry?.challenge !== undefined &&
        !entry.challenge.authRequired &&
        !hasCredentialTarget(state, obligation.context, entry.challenge.target)
      ) {
        state.buffer.start(probeChallenge(state, entry, entry.challenge))
      }
      state.obligations.delete(id)
      // A request's collected body is kept until it is given up
      for (const collector of state.requestCollectors.values()) {
        state.buffer.start(
          state.send(Network.disownData({ dataType: "request", collector, request: obligation.request }))
        )
      }
      yield* state.buffer.run(() =>
        state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "resolved", evidence: "bidi:network" })
      )
      return
    }
    case "Prompt": {
      if (decision._tag !== "Accept" && decision._tag !== "Dismiss") {
        return yield* Effect.fail(Kit.unsupported(decision._tag, "A prompt is accepted or dismissed"))
      }
      yield* Kit.protocol(state.send(BrowsingContext.handleUserPrompt({
        context: obligation.context,
        accept: decision._tag === "Accept",
        ...(decision._tag === "Accept" && Option.isSome(decision.promptText)
          ? { userText: decision.promptText.value }
          : {})
      })))
      return
    }
    case "FileChooser": {
      state.obligations.delete(id)
      if (decision._tag === "SetFiles" && obligation.element !== undefined) {
        yield* Kit.protocol(state.send(Input.setFiles({
          context: obligation.context,
          element: { sharedId: obligation.element },
          files: [...decision.files]
        })))
      }
      yield* state.buffer.run(() =>
        state.buffer.emit({
          _tag: "ObligationEnded",
          obligation: id,
          reason: "resolved",
          evidence: "bidi:input.setFiles"
        })
      )
      return
    }
  }
})

export const pausedRequestBody = Effect.fnUntraced(function*(state: State, id: Adapter.ObligationId) {
  const obligation = yield* obligationOf(state, id)
  if (obligation._tag !== "PausedRequest") return yield* Effect.fail(Kit.foreign(id))
  const data = yield* state.send(Network.getData({ dataType: "request", request: obligation.request })).pipe(
    Effect.map((result) => Option.some(result.bytes)),
    // A request without a body has no data to give
    Effect.catchIf(
      (error) =>
        error.reason._tag === "Rejected" &&
        /(no such|unavailable) network data|network data .* not found/i.test(error.message),
      () => Effect.succeedNone
    ),
    Effect.mapError(Kit.protocolError)
  )
  return Option.isNone(data) ? Option.none<Uint8Array>() : Option.some(yield* bytesOf(data.value, "network.getData"))
})

export const pausedResponseBody = (_state: State, _id: Adapter.ObligationId) =>
  Effect.fail(
    Kit.unsupported(
      "interception.responseBody",
      "Firefox's network.getData doesn't answer for a response paused as it starts until it's continued"
    )
  )
