/**
 * Obligations on stock WebKit: requests paused by its interception, at the request or the response, and dialogs,
 * which only a launched browser's Automation reports and answers (QUIRKS.md, Q206).
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as NetworkRequest from "../../NetworkRequest.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Automation from "../../webkit-automation-protocol/Automation.ts"
import * as Network from "../../webkit-stock-protocol/Network.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as ContentCoding from "../contentCoding.ts"
import * as HeaderFields from "../headerFields.ts"
import * as StatusPhrases from "../statusPhrases.ts"
import * as Urls from "../urls.ts"
import { automationOf, knownPageHandleOf, processOfContext } from "./automation.ts"
import { isConnectedLaunched, setInputFilesLaunched } from "./input.ts"
import { bodyOf, requestInitiator, servedBy } from "./network.ts"
import {
  endPause,
  type Event,
  type PageEntry,
  type RequestEntry,
  requestKey,
  type State,
  takePause,
  type TargetEntry
} from "./state.ts"

// ── Paused requests ───────────────────────────────────────────────────────────────────────────────────────

const pausedRequest = (
  hop: NetworkRequest.HopId,
  request: Pick<Network.Request, "url" | "method" | "headers">,
  entry: RequestEntry | undefined
) =>
  new NetworkRequest.NetworkRequest({
    hop,
    method: Kit.methodOf(request.method),
    url: Urls.reportedSent(request.url),
    ...HeaderFields.of(HeaderFields.fieldsOfJoined(request.headers)),
    resourceType: entry?.resourceType ?? "other",
    initiator: requestInitiator(entry, { _tag: "Unattributed" }),
    cause: entry?.cause ?? Option.none(),
    wallTime: entry?.wallTime ?? Date.now(),
    at: Adapter.now()
  })

/**
 * The page a paused request whose initiator names no frame or worker paused in, so the page's routes, and its
 * context's, decide it: stock WebKit pauses a request on its page's session, as for a service worker's script
 * download, which names no frame.
 */
const pausedIn = (request: NetworkRequest.NetworkRequest, target: TargetEntry) =>
  request.initiator._tag === "Unattributed" ? { page: target.page.id } : {}

// ── Dialogs: opened and closed, as stock WebKit's Automation says when asked (QUIRKS.md, Q206) ──────────────

export const promptOpened = (
  state: State,
  page: PageEntry,
  kind: "alert" | "confirm" | "prompt" | "beforeunload" | "unknown",
  message: string,
  defaultValue: string
) => {
  const prompt = state.ids.prompt()
  const obligation = state.ids.obligation()
  state.obligations.set(obligation, { _tag: "Prompt", id: obligation, prompt, page, answer: undefined })
  page.dialog = obligation
  state.buffer.emit({
    _tag: "ObligationOpened",
    obligation,
    subject: { _tag: "Prompt", prompt, page: page.id, kind, message, defaultValue }
  })
}

export const promptClosed = (
  state: State,
  page: PageEntry,
  evidence: string,
  only?: Adapter.ObligationId | undefined
) => {
  const id = page.dialog
  if (id === undefined || (only !== undefined && id !== only)) return
  page.dialog = undefined
  const obligation = state.obligations.get(id)
  if (obligation?._tag !== "Prompt") return
  state.obligations.delete(id)
  state.buffer.emit({
    _tag: "PromptClosed",
    prompt: obligation.prompt,
    // A dialog Strider didn't answer, as one the user closed: WebKit doesn't say how it closed
    outcome: obligation.answer === undefined
      ? { _tag: "Unknown" }
      : obligation.answer.accepted
      ? { _tag: "Accepted", text: obligation.answer.userText }
      : { _tag: "Dismissed" },
    // With no answer of Strider's outstanding, as after Automation rejected one, it closed some other way
    outside: obligation.answer === undefined
  })
  state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "resolved", evidence })
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Network.requestIntercepted, (params, { state, session, target }) => {
      if (target === undefined) return
      if (Urls.answeredLocally(params.request.url)) {
        // Not a request, so no route sees it
        return state.buffer.later(
          Network.interceptContinue({ requestId: params.requestId, stage: "request" }).pipe(Protocol.on(target.session))
        )
      }
      const request = state.requests.get(requestKey(session, params.requestId))
      if (request !== undefined) {
        // A route can change its headers, and its response won't say which were sent
        request.pausedHop = request.hop
        request.routedHeaders = undefined
      }
      state.pausedRequests.set(target, (state.pausedRequests.get(target) ?? 0) + 1)
      const obligation = state.ids.obligation()
      state.obligations.set(obligation, {
        _tag: "PausedRequest",
        id: obligation,
        target,
        requestId: params.requestId,
        phase: "request",
        postData: params.request.postData ?? request?.postData[request.redirects]
      })
      const snapshot = pausedRequest(
        request?.hop ?? state.ids.hop(state.ids.request(), 0),
        params.request,
        request
      )
      state.buffer.emit({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "PausedRequest",
          request: snapshot,
          ...pausedIn(snapshot, target),
          phase: "request",
          response: Option.none(),
          challenge: Option.none()
        }
      })
    })
    .on(Network.responseIntercepted, (params, { state, session, target }) => {
      if (target === undefined) return
      if (Urls.answeredLocally(params.response.url)) {
        return state.buffer.later(
          Network.interceptContinue({ requestId: params.requestId, stage: "response" }).pipe(
            Protocol.on(target.session)
          )
        )
      }
      const request = state.requests.get(requestKey(session, params.requestId))
      state.pausedRequests.set(target, (state.pausedRequests.get(target) ?? 0) + 1)
      const obligation = state.ids.obligation()
      state.obligations.set(obligation, {
        _tag: "PausedRequest",
        id: obligation,
        target,
        requestId: params.requestId,
        phase: "response",
        postData: request?.postData[request.redirects]
      })
      const hop = request?.hop ?? state.ids.hop(state.ids.request(), 0)
      // The pause carries only the response: the request is as its request event gave it. One with no entry had no
      // request event this adapter saw, so nothing says more than a GET with no headers
      const snapshot = pausedRequest(
        hop,
        {
          url: params.response.url,
          method: request?.method ?? "GET",
          headers: request?.requestHeaders ?? ({} as Network.Headers)
        },
        request
      )
      state.buffer.emit({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "PausedRequest",
          request: snapshot,
          ...pausedIn(snapshot, target),
          phase: "response",
          response: Option.some(
            new NetworkResponse.NetworkResponse({
              hop,
              url: Urls.reportedSent(params.response.url),
              status: Math.min(599, Math.max(100, params.response.status || 200)) as NetworkResponse.StatusCode,
              statusText: params.response.statusText,
              httpVersion: Option.none(),
              serverAddress: Option.none(),
              securityDetails: Option.none(),
              ...HeaderFields.of(HeaderFields.fieldsOfJoined(params.response.headers)),
              servedBy: servedBy(request, params.response),
              at: Adapter.now()
            })
          ),
          challenge: Option.none()
        }
      })
    })

// ── Operations ────────────────────────────────────────────────────────────────────────────────────────────

const obligationOf = (state: State, id: Adapter.ObligationId) =>
  Kit.lookup(state.ids, state.obligations, id, () => Kit.ended({ _tag: "Obligation", id }))

/**
 * WebKit's replies to an answer for a request it holds no longer. Its failure event doesn't say so: it accepts a
 * continue, and an answer at the response phase, after reporting the request failed.
 */
const notHeld = (error: Protocol.ProtocolError) =>
  error.reason._tag === "Rejected" &&
    /^(Unable to (fulfill|abort) request, it has already been processed|Missing pending intercept request for given requestId)$/
      .test(error.reason.description ?? "")
    ? "webkit:Network:not held"
    : undefined

export const resolve = Effect.fnUntraced(function*(
  state: State,
  id: Adapter.ObligationId,
  given: Adapter.Decision
) {
  const obligation = yield* obligationOf(state, id)
  let decision = given
  switch (obligation._tag) {
    case "PausedRequest": {
      const on = Protocol.on(obligation.target.session)
      const requestId = obligation.requestId as Network.RequestId
      // WebKit delivers a fulfilled body to the page as content, whatever its headers' Content-Encoding says; it
      // can fail only a request it paused before sending, so an undecodable body paused at its response goes as given
      decision = ContentCoding.forPage(given, obligation.phase === "request")
      const send = (() => {
        switch (decision._tag) {
          case "Continue": {
            const overrides = Option.getOrUndefined(decision.overrides)
            return obligation.phase === "response" || overrides === undefined
              ? Network.interceptContinue({ requestId, stage: obligation.phase }).pipe(on)
              : Network.interceptWithRequest({
                requestId,
                ...(overrides.url === undefined ? {} : { url: overrides.url }),
                ...(overrides.method === undefined ? {} : { method: overrides.method }),
                ...(overrides.headers === undefined ? {} : { headers: overrides.headers as Network.Headers }),
                ...(overrides.body === undefined ? {} : { postData: Kit.encodeBase64(overrides.body) })
              }).pipe(on)
          }
          case "ContinueResponse":
            return Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Unsupported({ method: "interception.responseHeaders" })
              })
            )
          case "Fulfill": {
            const entry = state.requests.get(requestKey(obligation.target.session, obligation.requestId))
            if (entry !== undefined) entry.fulfilled = true
            // A field's value can't hold a newline, so several cookies on lines of one value would make WebKit
            // refuse the response: they go joined with `, `, as the inspector reports repeated fields itself
            const headers = Object.fromEntries(
              Object.entries(decision.headers).map(([name, value]) => [name, value.split("\n").join(", ")])
            )
            // WebKit takes `mimeType` verbatim as the response's type and writes it over its Content-Type, so it
            // gets the type alone, without parameters or spaces; with none, `text/plain`, since it doesn't sniff a
            // fulfilled body and an empty type fails the load
            const essence = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1]
              ?.split(";")[0]?.trim()
            const mimeType = essence === undefined || essence === "" ? "text/plain" : essence
            const response = {
              requestId,
              content: Kit.encodeBase64(decision.body),
              base64Encoded: true,
              mimeType,
              status: decision.status,
              statusText: StatusPhrases.orStandard(decision.status, decision.statusText),
              headers: headers as Network.Headers
            }
            return obligation.phase === "response"
              ? Network.interceptWithResponse(response).pipe(on)
              : Network.interceptRequestWithResponse(response).pipe(on)
          }
          case "Fail":
            return obligation.phase === "request"
              ? decision.error === "failed"
                ? Network.interceptRequestWithError({ requestId, errorType: "General" }).pipe(on)
                // WebKit reports every reason as "Blocked by Web Inspector"
                : Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Unsupported({ method: "interception.abortReason" })
                  })
                )
              : Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Unsupported({ method: "resolve Fail at the response stage" })
                })
              )
          default:
            return Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Unsupported({ method: `resolve ${decision._tag}` })
              })
            )
        }
      })()
      yield* Kit.answerPause(
        obligation,
        send,
        (evidence) => state.buffer.run(() => endPause(state, obligation, evidence)),
        notHeld
      )
      if (decision._tag === "Continue" && obligation.phase === "request") {
        // What WebKit accepted, kept only once it has: a refused continue leaves nothing to report
        const headers = Option.getOrUndefined(decision.overrides)?.headers
        const entry = state.requests.get(requestKey(obligation.target.session, obligation.requestId))
        if (entry !== undefined && headers !== undefined) entry.routedHeaders = headers as Network.Headers
      }
      takePause(state, obligation)
      yield* state.buffer.run(() =>
        state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "resolved", evidence: "webkit:Network" })
      )
      return
    }
    case "FileChooser": {
      // The browser cancelled the chooser as it opened: only chosen files are left to set. Automation makes no node
      // handle for an element outside its document, so files for one aren't sent, nor for a chooser whose input
      // wasn't identified; a refused decision leaves the obligation for the cancel that follows
      if (decision._tag === "SetFiles") {
        if (obligation.element === undefined) {
          return yield* Effect.fail(Kit.unsupported(
            "fileChooser",
            "the chooser's input wasn't identified: an input inside a closed shadow root is found only when a script opens it with click or showPicker"
          ))
        }
        if (!(yield* isConnectedLaunched(state, obligation.element))) {
          return yield* Effect.fail(Kit.unsupported(
            "fileChooser.detachedInput",
            "stock WebKit's Automation makes no node handle for an input that isn't in the document"
          ))
        }
        yield* setInputFilesLaunched(state, obligation.element, decision.files)
      }
      state.obligations.delete(id)
      yield* state.buffer.run(() =>
        state.buffer.emit({
          _tag: "ObligationEnded",
          obligation: id,
          reason: "resolved",
          evidence: "webkit:Automation.setFilesForInputFileUpload"
        })
      )
      return
    }
    case "Prompt": {
      // A dialog is reported, and answered, through Automation (QUIRKS.md, Q206); attached, none is reported
      if (decision._tag !== "Accept" && decision._tag !== "Dismiss") {
        return yield* Effect.fail(Kit.unsupported(decision._tag, "A dialog is accepted or dismissed"))
      }
      // A dialog answered already, or closed, is over
      if (obligation.page.dialog !== id || obligation.answer !== undefined) {
        return yield* Effect.fail(Kit.ended({ _tag: "Obligation", id }))
      }
      const handle = yield* knownPageHandleOf(state, obligation.page)
      const process = yield* processOfContext(state, obligation.page.context)
      const promptText = decision._tag === "Accept" ? Option.getOrUndefined(decision.promptText) : undefined
      if (promptText !== undefined) {
        // Only a prompt takes text; Automation says so of any other dialog
        yield* automationOf(
          process,
          Automation.setUserInputForCurrentJavaScriptPrompt({
            browsingContextHandle: handle,
            userInput: promptText
          })
        ).pipe(
          Effect.mapError(() => Kit.unsupported("prompt.respond", "the dialog wasn't a prompt, so it takes no text"))
        )
      }
      // Saved as it is sent, so a close the dialog poll sees before the reply reports it; one Automation rejects
      // isn't the answer, and after most rejections a later decision is still sent
      const answer = { accepted: decision._tag === "Accept", userText: Option.fromUndefinedOr(promptText) }
      obligation.answer = answer
      yield* (decision._tag === "Accept"
        ? Automation.acceptCurrentJavaScriptDialog({ browsingContextHandle: handle })
        : Automation.dismissCurrentJavaScriptDialog({ browsingContextHandle: handle })).pipe(
          Protocol.on(process.automation),
          Effect.tapError((error) =>
            Effect.suspend(() => {
              if (obligation.answer === answer) obligation.answer = undefined
              // No dialog is showing, so this one closed some other way: it ends now, closed as `Unknown`, so a
              // dialog the page opens before the next poll is reported as a new one
              return error.reason._tag === "Rejected" && error.reason.description === "NoJavaScriptDialog" &&
                  obligation.page.dialog === id
                ? state.buffer.run(() =>
                  promptClosed(state, obligation.page, "webkit:Automation.acceptCurrentJavaScriptDialog")
                )
                : Effect.void
            })
          ),
          Kit.protocol
        )
      // Only this dialog: if a poll saw it close before the reply, the page may show another by now
      yield* state.buffer.run(() =>
        promptClosed(state, obligation.page, "webkit:Automation.acceptCurrentJavaScriptDialog", id)
      )
      return
    }
  }
})

export const pausedRequestBody = (state: State, id: Adapter.ObligationId) =>
  Effect.flatMap(obligationOf(state, id), (obligation) =>
    obligation._tag !== "PausedRequest"
      ? Effect.fail(Kit.unsupported("pausedRequestBody", "A dialog has no request body"))
      : Effect.succeed(
        obligation.postData === undefined ? Option.none<Uint8Array>() : Option.some(bodyOf(obligation.postData))
      ))

export const pausedResponseBody = (_state: State, _id: Adapter.ObligationId) =>
  Effect.fail(
    Kit.unsupported(
      "interception.responseBody",
      "WebKit's Network.getResponseBody has no content for a response paused there"
    )
  )
