/**
 * Obligations on BiDi: paused requests, prompts and file choosers, and the decisions that resolve them.
 * Intercepts are compiled to BiDi URL patterns that cover each glob, and the glob itself is checked here: a
 * paused request no registration matches continues at once. BiDi can't scope an intercept to a user context, so
 * one scoped to a user context intercepts browser-wide and filters here too.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Input from "../../bidi-protocol/Input.ts"
import * as Network from "../../bidi-protocol/Network.ts"
import * as NetworkRequest from "../../NetworkRequest.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import type * as L1Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as ContentCoding from "../contentCoding.ts"
import * as Declarations from "../declarations.ts"
import * as HeaderFields from "../headerFields.ts"
import * as StatusPhrases from "../statusPhrases.ts"
import * as Urls from "../urls.ts"
import * as Carry from "./carry.ts"
import { setFilesError } from "./input.ts"
import { bidiHeaders, bytesOf, bytesText, fieldsOf, headersOf, originOf, reportedUrl, resourceType } from "./mapping.ts"
import {
  clearCloseRequests,
  type ContextEntry,
  type Event,
  type HeldChallenge,
  isChallengeResponse,
  type NavigableEntry,
  navigableOf,
  navigationOfRequest,
  networkContextOf,
  type ObligationEntry,
  type PendingAnswer,
  type Phase,
  placement,
  type RequestEntry,
  settleChallenge,
  type State
} from "./state.ts"
import { endNavigation } from "./tree.ts"
import * as Windows from "./windows.ts"

// ── Paused requests ───────────────────────────────────────────────────────────────────────────────────────

export const requestSnapshot = (
  params: { readonly request: Network.RequestData },
  request: RequestEntry
) =>
  new NetworkRequest.NetworkRequest({
    hop: request.hop,
    method: Kit.methodOf(params.request.method),
    url: Urls.reportedSent(reportedUrl(params.request)),
    ...HeaderFields.of(fieldsOf(params.request.headers)),
    resourceType: resourceType(params.request),
    // As the hop's `network.beforeRequestSent` attributed it
    initiator: request.hopNavigable === undefined
      ? { _tag: "Unattributed" }
      : {
        _tag: "Document",
        navigable: request.hopNavigable.id,
        navigation: Option.fromUndefinedOr(navigationOfRequest(request))
      },
    cause: request.cause,
    wallTime: request.wallTime,
    at: Adapter.now()
  })

/**
 * Where a paused request belongs, for its routes and its owner alike: the navigable it was blocked in, while Strider
 * knows it; else the page of the frame it started in, while that page is open, as for a keepalive request's redirect
 * after its iframe was removed; else its context. `owner` names that page or context for the fold when the request's
 * initiator names no frame Strider still knows.
 */
const pausedIn = (
  state: State,
  request: NetworkRequest.NetworkRequest,
  blockedIn: NavigableEntry | undefined,
  entry: RequestEntry | undefined,
  context: ContextEntry | undefined
): {
  readonly where: Declarations.Placement | undefined
  readonly owner: { readonly page?: L1Target.NavigableId; readonly context?: UserContext.Id }
} => {
  const live = (navigable: NavigableEntry | undefined): navigable is NavigableEntry =>
    navigable !== undefined && navigableOf(state, navigable.bidi) === navigable
  const started = entry?.navigable?.page
  const base = live(blockedIn) ? blockedIn : live(started) ? started : undefined
  const where = base !== undefined ? placement(base) : context === undefined ? undefined : { context: context.id }
  if (request.initiator._tag === "Document" && live(entry?.hopNavigable)) return { where, owner: {} }
  return {
    where,
    owner: base !== undefined ? { page: base.page.id } : context === undefined ? {} : { context: context.id }
  }
}

/** Continues a paused request as if nothing had paused it. */
export const continued = (state: State, phase: Phase, request: Network.Request, authSource?: "server" | "proxy") =>
  phase === "auth"
    ? state.send(Network.continueWithAuth({ request, action: authSource === undefined ? "cancel" : "default" }))
    : phase === "response"
    ? state.send(Network.continueResponse({ request }))
    : state.send(Network.continueRequest({ request }))

/**
 * A blocked request becomes an obligation if a registration's glob matches it, and says so; otherwise it continues,
 * after the fold, never on it.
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
  preFacts?: ReadonlyArray<Adapter.Fact>
): boolean => {
  const entry = state.requests.get(params.request.request)
  const context = networkContextOf(state, params, entry)
  const { owner, where } = pausedIn(state, request, navigableOf(state, params.context), entry, context)
  const wanted = [...state.intercepts.values()].some((intercept) =>
    (params.intercepts ?? []).includes(intercept.bidi) && intercept.phases.includes(phase) &&
    (where === undefined
      ? intercept.scope._tag === "Browser"
      : Declarations.covers(intercept.scope, where)) &&
    (intercept.globs.length === 0 || intercept.globs.some((glob) => glob.test(Urls.sent(reportedUrl(params.request)))))
  )
  // A later hop of a chain whose headers a continue changed carries the change, applied to the headers the browser
  // gives this hop
  const carried = phase === "request" ? state.carried.get(params.request.request)?.change : undefined
  if (!wanted) {
    // Going on unanswered gives no credentials of Strider's, so a challenge's response is the hop's
    if (phase === "auth") settleChallenge(state, entry)
    const resume = carried === undefined
      ? continued(state, phase, params.request.request, authSource)
      : state.send(Network.continueRequest({
        request: params.request.request,
        headers: bidiHeaders(Kit.applyHeaderChange(carried, headersOf(params.request.headers)))
      }))
    if (
      phase === "response" && entry !== undefined && Option.isSome(response) &&
      isChallengeResponse(context, params.request.request, response.value)
    ) {
      entry.challenge = {
        preFacts: preFacts ?? [],
        response: response.value,
        pendingContinue: false
      }
    }
    state.buffer.later(resume)
    return false
  }
  const obligation = state.ids.obligation()
  state.obligations.set(obligation, {
    _tag: "PausedRequest",
    id: obligation,
    request: params.request.request,
    phase,
    headers: params.request.headers,
    bodySize: params.request.bodySize,
    carried,
    url: params.request.url,
    navigation: params.navigation !== null,
    context,
    response: phase === "response" ? Option.getOrUndefined(response) : undefined,
    ...(phase === "response" && preFacts !== undefined ? { preFacts } : {})
  })
  state.buffer.emit({
    _tag: "ObligationOpened",
    obligation,
    subject: {
      _tag: "PausedRequest",
      request: carried === undefined ? request : new NetworkRequest.NetworkRequest({
        ...request,
        ...HeaderFields.of(HeaderFields.fieldsOf(Kit.applyHeaderChange(carried, headersOf(params.request.headers))))
      }),
      ...owner,
      phase,
      response,
      authSource,
      challenge: challenge === undefined
        ? Option.none()
        : Option.some({ origin: originOf(params.request.url), scheme: challenge.scheme, realm: challenge.realm })
    }
  })
  return true
}

/**
 * Reports a route's continue that its request's last event settled before the command's reply: completion reports
 * the response with the status and headers Firefox delivered, and a failure reports none. The reply then reports
 * nothing more.
 */
export const settled = (
  state: State,
  entry: RequestEntry,
  delivered: Pick<NetworkResponse.NetworkResponse, "status" | "statusText" | "headers" | "headerFields"> | undefined
) => {
  const answering = entry.answering
  if (answering === undefined) return
  entry.answering = undefined
  if (delivered !== undefined) {
    for (const fact of answering.preFacts) state.buffer.emit(fact)
    state.buffer.emit({
      _tag: "ResponseReceived",
      response: new NetworkResponse.NetworkResponse({ ...answering.response, ...delivered })
    })
  }
}

/**
 * Continues a paused response, reported as the page gets it, with the status and headers the route continued it
 * with. It is reported when the browser accepts the command; a refused one reports nothing, and the response stays
 * paused for the default. Completion before the reply reports what Firefox delivered instead, and a failure or the
 * end of the request's page reports nothing. If the continued response is a challenged 401 or 407, it is held as a
 * challenge once accepted rather than reported immediately.
 */
const responded = <A, E>(
  state: State,
  obligation: Extract<ObligationEntry, { _tag: "PausedRequest" }>,
  status: number | undefined,
  headers: Readonly<Record<string, string>> | undefined,
  send: Effect.Effect<A, E>
): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    const original = obligation.response
    const entry = state.requests.get(obligation.request)
    if (original === undefined || entry === undefined) return send
    const preFacts = obligation.preFacts ?? []
    const response = new NetworkResponse.NetworkResponse({
      ...original,
      ...(status === undefined ? {} : {
        status: status as NetworkResponse.StatusCode,
        statusText: StatusPhrases.of(status)
      }),
      ...(headers === undefined ? {} : HeaderFields.of(fieldsOf(bidiHeaders(headers))))
    })
    if (isChallengeResponse(obligation.context, obligation.request, response)) {
      const challenge: HeldChallenge = {
        preFacts,
        response,
        pendingContinue: true
      }
      entry.challenge = challenge
      return send.pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            if (entry.challenge === challenge && challenge.pendingContinue) entry.challenge = undefined
          })
        ),
        Effect.tap(() =>
          state.buffer.run(() => {
            if (entry.challenge !== challenge) return
            challenge.pendingContinue = false
          })
        )
      )
    }
    const answering: PendingAnswer = { preFacts, response }
    entry.answering = answering
    return send.pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          if (entry.answering === answering) entry.answering = undefined
        })
      ),
      // The request spans its redirect hops: a reply reports only the answer its own command carried, if nothing
      // has settled or replaced it since
      Effect.tap(() =>
        state.buffer.run(() => {
          if (entry.answering !== answering) return
          entry.answering = undefined
          for (const fact of answering.preFacts) state.buffer.emit(fact)
          state.buffer.emit({ _tag: "ResponseReceived", response })
        })
      )
    )
  })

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
      if (request === undefined && params.isBlocked && state.siteIcons.has(params.request.request)) {
        // The browser's own ask for the site's icon: no route sees it, so the browser answers its challenge as it would
        return void state.buffer.later(continued(state, "auth", params.request.request, "server"))
      }
      if (request === undefined) return
      if (request.challenge !== undefined) request.challenge.pendingContinue = false
      // The browser answers a challenge nothing blocks, with no credentials of Strider's
      if (!params.isBlocked) {
        settleChallenge(state, request)
        return
      }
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
            proxyChallenge !== undefined &&
            params.response.authChallenges?.some((challenge) =>
              challenge.scheme.toLowerCase() === proxyChallenge.scheme.toLowerCase() &&
              challenge.realm === proxyChallenge.realm
            )
        ? "proxy"
        : params.response.status === 407 && proxyHeader === undefined && website !== undefined &&
            params.response.authChallenges?.length === 0 && context?.proxyAttempts?.has(params.request.request) === true
        ? "server"
        : undefined
      if (source === "proxy" && context?.proxy?.credentials !== undefined) {
        const attempted = context.proxyAttempts?.has(params.request.request) === true
        context.proxyAttempts ??= new Set()
        context.proxyAttempts.add(params.request.request)
        if (attempted) settleChallenge(state, request)
        else if (request.challenge !== undefined) request.challenge.asked = true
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
      const paused = pause(
        state,
        params,
        "auth",
        requestSnapshot(params, request),
        Option.none(),
        challenge,
        source
      )
      if (paused && request.challenge !== undefined) request.challenge.asked = true
    })
    .on(BrowsingContext.userPromptOpened, (params, { state }) => {
      const navigable = navigableOf(state, params.context)
      if (navigable === undefined) {
        return
      }
      const prompt = state.ids.prompt()
      const obligation = state.ids.obligation()
      // Firefox takes commands in order, so a close's prompt is its page's first once the navigations commanded
      // before the close have started
      const page = navigable.page
      const closes = params.type === "beforeunload" && page.closeRequested !== undefined &&
        !page.expected.list.some((expected) => page.closeAfter?.has(expected.id)) &&
        !Array.from(state.obligations.values()).some((open) =>
          open._tag === "Prompt" && open.closes && navigableOf(state, open.context)?.page === page
        )
      state.obligations.set(obligation, {
        _tag: "Prompt",
        id: obligation,
        prompt,
        context: params.context,
        beforeUnload: params.type === "beforeunload",
        closes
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
            clearCloseRequests(navigable.page)
            // Staying ends a traversal the prompt holds. Firefox reports its failure before or after the answer
            // In an iframe the prompt is linked to a navigation only while a traversal of the page watches it, and
            // staying ends whatever it holds there
            if (
              obligation.navigation !== undefined && (obligation.navigation.traversal || navigable.page !== navigable)
            ) {
              endNavigation(
                state,
                obligation.navigation,
                { _tag: "Canceled", reason: "beforeunload" },
                "bidi:browsingContext.userPromptClosed"
              )
            }
          }
          // The blank tab the close added to keep its window goes again, leaving the page alone there, unless another
          // close of the page still needs it
          const page = navigable?.page
          const keepBlank = page !== undefined && (
            page.closing !== undefined ||
            page.closePreparing === true ||
            page.closeConfirmed === true ||
            (page.promptPreparing ?? 0) > 0
          )
          if (!keepBlank) {
            const blank = Windows.refused(state, params.context)
            if (blank !== undefined) {
              state.buffer.later(Windows.close(state, blank))
            }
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
        return responded(
          state,
          obligation,
          undefined,
          overrides?.headers,
          state.send(Network.continueResponse({
            request,
            ...(overrides?.headers === undefined ? {} : { headers: bidiHeaders(overrides.headers) })
          }))
        )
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
      // Firefox attaches none of its store's cookies to the headers a continue gives, so the request keeps the
      // Cookie Firefox chose for it when it paused, by its credentials mode, SameSite, and partition
      const withCookie = headers === undefined ? undefined : [
        ...headers.filter((header) => header.name.toLowerCase() !== "cookie"),
        ...obligation.headers.filter((header) => header.name.toLowerCase() === "cookie")
      ]
      const send = state.send(Network.continueRequest({
        request,
        ...(overrides?.url === undefined ? {} : { url: overrides.url }),
        ...(overrides?.method === undefined ? {} : { method: overrides.method }),
        ...(withCookie === undefined ? {} : { headers: withCookie }),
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
      return responded(
        state,
        obligation,
        Option.getOrUndefined(decision.status),
        Option.getOrUndefined(decision.headers),
        state.send(Network.continueResponse({
          request,
          ...(Option.isSome(decision.status)
            ? { statusCode: decision.status.value, reasonPhrase: StatusPhrases.of(decision.status.value) }
            : {}),
          ...(Option.isSome(decision.headers) ? { headers: bidiHeaders(decision.headers.value) } : {})
        }))
      )
    case "Fulfill": {
      // Firefox has no fulfill at the response phase, and leaves a refused one paused
      if (obligation.phase === "response") return refused("interception.responseFulfill")
      // Firefox reports what a route made as an ordinary response
      const entry = state.requests.get(obligation.request)
      if (entry !== undefined) entry.fulfilled = true
      return state.send(Network.provideResponse({
        request,
        statusCode: decision.status,
        reasonPhrase: StatusPhrases.orStandard(decision.status, decision.statusText),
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

/**
 * Gives up a request's collected body, which Firefox otherwise keeps, to each collector whose scope covers the
 * request. Where its page isn't known, to every collector: one that doesn't hold it only refuses.
 */
const giveUpBody = (state: State, request: Network.Request, entry: RequestEntry | undefined) => {
  const navigable = entry?.hopNavigable ?? entry?.navigable
  for (const { collector, scope } of state.requestCollectors.values()) {
    if (navigable !== undefined && !Declarations.covers(scope, placement(navigable))) continue
    state.buffer.start(state.send(Network.disownData({ dataType: "request", collector, request })))
  }
}

/**
 * Gives up the body a pause held, where there was one: `held` is what was read as its answer was sent, so a body the
 * request sent again after credentials has since brought stays.
 */
const releaseBody = (
  state: State,
  request: Network.Request,
  entry: RequestEntry | undefined,
  held: Network.RequestData | undefined
) => {
  // A request without an entry may hold a body
  if (entry === undefined || held !== undefined) giveUpBody(state, request, entry)
  if (entry !== undefined && entry.heldBody === held) entry.heldBody = undefined
}

/** Takes a pause whose request Firefox holds no longer out of the obligations. */
const endPause = (state: State, id: Adapter.ObligationId, evidence: string) => {
  if (state.obligations.delete(id)) {
    state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "targetGone", evidence })
  }
}

/** Firefox's reply to an answer for an id it holds no request under. */
const notHeld = (error: Protocol.ProtocolError) =>
  error.reason._tag === "Rejected" && error.reason.code === "no such request"
    ? "bidi:network:no such request"
    : undefined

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
      // Only credentials sent make Firefox send the request again; any other answer leaves the challenge the response
      const credentials = decision._tag === "ProvideCredentials" &&
        (decision.once !== true || (entry !== undefined && entry.credentialsAttempted !== true))
      if (obligation.phase === "auth" && !credentials) yield* state.buffer.run(() => settleChallenge(state, entry))
      // A route's continue lets the response go. Marked before it is sent, since the document can commit next
      if (
        obligation.phase === "response" && entry !== undefined &&
        (decision._tag === "Continue" || decision._tag === "ContinueResponse")
      ) yield* state.buffer.run(() => entry.respondedHop = entry.hop)
      // Read before the answer: the request sent again can arrive before the answer's reply
      const held = entry?.heldBody
      yield* Kit.answerPause(id, decide(state, obligation, decision), notHeld, (evidence) =>
        state.buffer.run(() => {
          releaseBody(state, obligation.request, entry, held)
          endPause(state, id, evidence)
        }))
      state.obligations.delete(id)
      releaseBody(state, obligation.request, entry, held)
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
      // A refused decision leaves the obligation for the cancel fallback that follows
      if (decision._tag === "SetFiles" && obligation.element !== undefined) {
        yield* state.send(Input.setFiles({
          context: obligation.context,
          element: { sharedId: obligation.element },
          files: [...decision.files]
        })).pipe(Effect.mapError(setFilesError(decision.files)))
      }
      state.obligations.delete(id)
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
  // A request's data is its first body, which a hop that sent none would still be given (QUIRKS.md, Q183)
  if (obligation.bodySize === 0) return Option.none<Uint8Array>()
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

/**
 * Firefox is sent a fulfilled body with the codings its headers name, and decodes it itself, so only a body with no
 * coding but `identity`, or an empty one, is the content the page reads.
 */
export const fulfilledContent = (fulfillment: Adapter.Fulfillment): Option.Option<Uint8Array> =>
  fulfillment.body.length === 0 || ContentCoding.named(fulfillment.headers).length === 0
    ? Option.some(new Uint8Array(fulfillment.body))
    : Option.none()
