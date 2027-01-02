/**
 * Deciding obligations (CONCEPTS.md §5): a dialog, a file chooser or a paused request, apart from the fold and from
 * any handler's fiber. The fold chooses who decides as it folds the obligation's opening, in order with the
 * registrations before it: the page's latest handler, or a request's routes, and the context's policy. A decider in
 * the model's scope asks them, delivers the decision through the adapter, and has the fold publish what it decided.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Redacted from "effect/Redacted"
import * as References from "effect/References"
import * as Result from "effect/Result"
import * as Diagnostics from "../Diagnostics.ts"
import type * as Url from "../Url.ts"
import * as Adapter from "./adapter.ts"
import type * as Fold from "./fold.ts"
import * as Handoff from "./handoff.ts"
import type * as Model from "./model.ts"
import * as Redaction from "./redaction.ts"

/** An obligation that opened, with who decides it, as the fold chose when it opened. */
export type Obligation =
  | {
    readonly _tag: "Prompt"
    readonly obligation: Adapter.ObligationId
    readonly prompt: Model.PromptEvent
    readonly page: Option.Option<Model.PageEntry>
    /** The page's latest `Dialog.handle`. */
    readonly handler: Option.Option<Model.Handler<Model.PromptEvent>>
    readonly context: Option.Option<Model.ContextEntry>
    /** What decides when no handler does: the context's `dialogs` policy, if it has one. */
    readonly policy: Option.Option<Model.DialogPolicy>
  }
  | {
    readonly _tag: "FileChooser"
    readonly obligation: Adapter.ObligationId
    readonly chooser: Model.FileChooserEvent
    readonly page: Option.Option<Model.PageEntry>
    /** The page's latest `FileChooser.handle`. */
    readonly handler: Option.Option<Model.Handler<Model.FileChooserEvent>>
    readonly context: Option.Option<Model.ContextEntry>
    /** Whether the library created the context, so a chooser no handler answers is canceled. */
    readonly owned: boolean
  }
  | {
    readonly _tag: "PausedRequest"
    readonly obligation: Adapter.ObligationId
    readonly paused: Model.PausedRequestEvent
    readonly owner: Model.Owner
    /**
     * The routes of its phase, in the order they are asked: the page's, then the context's, the most recent first.
     * Each is matched as it is reached, against the URL the routes before it left.
     */
    readonly routes: ReadonlyArray<Model.RouteEntry>
  }

/**
 * Decides each obligation the fold hands over, each in a fiber of its own in the model's scope, once the model has
 * its adapter.
 */
export const run = (options: {
  readonly fold: Fold.Fold
  readonly connected: Deferred.Deferred<Adapter.AdapterConnection>
}): Effect.Effect<never, never, never> =>
  Effect.gen(function*() {
    const scope = yield* Effect.scope
    const { fold } = options
    return yield* Effect.forever(
      Effect.flatMap(
        Queue.take(fold.obligations),
        (obligation) =>
          Effect.flatMap(
            Deferred.await(options.connected),
            (adapter) => decide(fold, adapter, obligation).pipe(Effect.forkIn(scope), Effect.asVoid)
          )
      )
    )
  }).pipe(Effect.scoped) as Effect.Effect<never>

const decide = (fold: Fold.Fold, adapter: Adapter.AdapterConnection, obligation: Obligation): Effect.Effect<void> => {
  switch (obligation._tag) {
    case "Prompt":
      return decidePrompt(fold, adapter, obligation)
    case "FileChooser":
      return decideChooser(fold, adapter, obligation)
    case "PausedRequest":
      return decideRequest(fold, adapter, obligation)
  }
}

/** Sends a decision the policy or the default makes; an obligation that ended meanwhile needs none. */
const resolve = (adapter: Adapter.AdapterConnection, obligation: Adapter.ObligationId, decision: Adapter.Decision) =>
  Effect.ignore(adapter.resolve(obligation, decision))

/**
 * Why a handler's decision didn't apply, when it still needs one: `None` for an obligation that ended, which has
 * nothing left to decide; else the backend refused it, as text for a dialog that takes none, and it is still open.
 */
const refused = (exit: Exit.Exit<unknown, Adapter.AdapterError>): Option.Option<string> => {
  if (Exit.isSuccess(exit)) return Option.none()
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
  if (failure === undefined || failure.error.reason._tag === "Gone" || failure.error.reason._tag === "Foreign") {
    return Option.none()
  }
  return Option.some(failure.error.message)
}

const logUnhandled = (message: string) =>
  Effect.flatMap(
    References.UnhandledLogLevel,
    (level) => level === undefined ? Effect.void : Effect.logWithLevel(level)(message)
  )

/**
 * A dialog: the handler the fold chose, its applied decision published on the page's `handledDialog`; else, or if
 * it doesn't decide, the context's policy, reported as an `AutoResolution`; else nothing, and operations on the page fail with `PromptBlocking`.
 * Who decides is recorded before the decision is sent, so the dialog's close (`DialogClose`) names them.
 */
const decidePrompt = Effect.fnUntraced(function*(
  fold: Fold.Fold,
  adapter: Adapter.AdapterConnection,
  { context, handler, obligation, page, policy, prompt }: Extract<Obligation, { readonly _tag: "Prompt" }>
) {
  if (Option.isSome(handler)) {
    const decision = yield* handler.value.decide(prompt, obligation)
    if (Option.isSome(decision)) {
      yield* fold.deciding(prompt.prompt, { _tag: "Handler" })
      const sent = yield* Effect.exit(adapter.resolve(obligation, decision.value))
      if (Exit.isSuccess(sent)) {
        if (Option.isSome(page)) {
          // A stay, which a `close` waiting on the prompt fails with. The adapter's `resolve` of a stay returns once the
          // browser has ended the close or navigation the prompt held, so the next one the caller makes isn't folded into it
          if (
            prompt.kind === "beforeunload" && decision.value._tag === "Dismiss" &&
            sent.value !== "CloseRequestsResolved"
          ) yield* fold.stayed(page.value)
          yield* fold.handledPrompt(page.value, {
            prompt,
            decision: decision.value,
            registration: handler.value.registration,
            at: Adapter.now()
          })
        }
        return
      }
      // Not applied, so not its decision, however it failed: what decides next records itself
      yield* fold.deciding(prompt.prompt, undefined)
      const why = refused(sent)
      if (Option.isNone(why)) return
      yield* logUnhandled(
        `Dialog.handle: the handler's decision for the ${prompt.kind} couldn't be applied, so the context's policy decides: ${why.value}`
      )
    }
  }
  if (Option.isNone(page)) return
  if (
    Option.isNone(context) || Option.isNone(policy) || policy.value === "leaveOpen" ||
    Option.exists((yield* page.value.state.get).owner, Handoff.leavesOpen)
  ) {
    // Whatever closes it now is outside Strider
    yield* fold.deciding(prompt.prompt, undefined)
    return yield* fold.undecided(page.value, prompt)
  }
  // `beforeunload` is accepted under "dismiss", so closing never hangs (CONCEPTS.md §5)
  const accept = policy.value === "accept" || prompt.kind === "beforeunload"
  yield* fold.deciding(prompt.prompt, { _tag: "Policy", policy: policy.value })
  yield* fold.autoResolved(
    { page, context },
    { _tag: "Dialog", prompt, decision: accept ? "accept" : "dismiss", policy: policy.value, at: Adapter.now() }
  )
  const sent = yield* Effect.exit(
    adapter.resolve(obligation, accept ? { _tag: "Accept", promptText: Option.none() } : { _tag: "Dismiss" })
  )
  // A decision that wasn't applied, however it failed, didn't close the dialog: whatever closes it is outside Strider
  if (Exit.isFailure(sent)) yield* fold.deciding(prompt.prompt, undefined)
})

/**
 * A file chooser, as a dialog is decided: the handler the fold chose, else, or if the backend refuses its decision,
 * cancel, reported as an `AutoResolution`, in a context the library created. A chooser in another context is left as the browser has it.
 */
const decideChooser = Effect.fnUntraced(function*(
  fold: Fold.Fold,
  adapter: Adapter.AdapterConnection,
  { chooser, context, handler, obligation, owned, page }: Extract<Obligation, { readonly _tag: "FileChooser" }>
) {
  if (Option.isSome(handler)) {
    const decision = yield* handler.value.decide(chooser, obligation)
    if (Option.isSome(decision)) {
      // A handler's files are set under its deadline, as part of its decision, which leaves nothing to send; a
      // refusal there fails the handler, which reports it, and the chooser is canceled below
      if (decision.value._tag === "SetFiles") return
      const sent = yield* Effect.exit(adapter.resolve(obligation, decision.value))
      const why = refused(sent)
      if (Option.isNone(why)) return
      // Not applied, so the chooser is canceled as for a handler that failed
      yield* logUnhandled(
        `FileChooser.handle: the handler's decision for the file chooser couldn't be applied, so canceling it decides: ${why.value}`
      )
    }
  }
  if (Option.isNone(page) || Option.isNone(context) || !owned) return
  yield* fold.autoResolved({ page, context }, { _tag: "FileChooser", chooser, decision: "cancel", at: Adapter.now() })
  yield* resolve(adapter, obligation, { _tag: "Cancel" })
})

/**
 * A paused request: the routes the fold chose that match it, in order, until one decides. A route that falls
 * through with changes passes them to the ones below, which match its new URL, and to the default. The default,
 * continue, applies when none matches; when every one that matched fell through or failed, or the backend refused
 * a decision, it is also published as an `AutoResolution`.
 */
const decideRequest = (
  fold: Fold.Fold,
  adapter: Adapter.AdapterConnection,
  request: Extract<Obligation, { readonly _tag: "PausedRequest" }>
): Effect.Effect<void> => {
  // What the routes asked do once the request is decided, such as removing one that has run out of uses
  const settled: Array<Effect.Effect<void>> = []
  return decideByRoutes(fold, adapter, request, settled).pipe(
    Effect.ensuring(Effect.sync(() => fold.requestDecided(request.obligation))),
    Effect.ensuring(Effect.suspend(() => Effect.all(settled, { discard: true })))
  )
}

/**
 * Records on the request's hop what a decision the browser took sent, when it continued the request with changes,
 * so what reads the request as sent, such as a HAR, sees them.
 */
const continued = (
  fold: Fold.Fold,
  adapter: Adapter.AdapterConnection,
  paused: Model.PausedRequestEvent,
  decision: Adapter.Decision
) => {
  if (paused.phase !== "request" || decision._tag !== "Continue" || Option.isNone(decision.overrides)) {
    return Effect.void
  }
  const { body, headers, method, url } = decision.overrides.value
  if (url === undefined && method === undefined && headers === undefined && body === undefined) return Effect.void
  return fold.continued(paused.request.hop, {
    url: (url ?? paused.request.url) as Url.Url,
    method: (method ?? paused.request.method) as Model.ContinuedRequest["method"],
    headers: Option.fromUndefinedOr(sentHeaders(adapter, paused.request.headers, headers, body)),
    body: Option.fromUndefinedOr(body)
  })
}

/**
 * The headers a continue with changes sent: the route's set, or the request's own where only its body changed. A
 * route's set has no `Content-Length`, which the adapter or the browser states: the new body's length where there is
 * one, and the request's own otherwise. `Cookie` is the paused request's where the adapter sends that one again
 * (`continueKeepsCookie`), and left out elsewhere, where only the browser's report says which one went.
 */
const sentHeaders = (
  adapter: Adapter.AdapterConnection,
  paused: Readonly<Record<string, unknown>>,
  given: Readonly<Record<string, string>> | undefined,
  body: Uint8Array | undefined
): Readonly<Record<string, string>> | undefined => {
  if (given === undefined && body === undefined) return undefined
  const isLength = (name: string) => name.toLowerCase() === "content-length"
  const own = Object.entries(paused).map(([name, value]): [string, string] => [
    name,
    Redacted.isRedacted(value) ? String(Redacted.value(value)) : String(value)
  ])
  const isCookie = (name: string) => name.toLowerCase() === "cookie"
  const cookie = adapter.continueKeepsCookie ? own.filter(([name]) => isCookie(name)) : []
  const length = body === undefined
    ? own.filter(([name]) => isLength(name))
    : [["content-length", String(body.length)] as const]
  return Object.fromEntries([
    ...(given === undefined ? own : Object.entries(given)).filter(([name]) => !isLength(name) && !isCookie(name)),
    ...cookie,
    ...length
  ])
}

const decideByRoutes = Effect.fnUntraced(function*(
  fold: Fold.Fold,
  adapter: Adapter.AdapterConnection,
  { obligation, owner, paused, routes }: Extract<Obligation, { readonly _tag: "PausedRequest" }>,
  settled: Array<Effect.Effect<void>>
) {
  // Never the browser's own prompt at a challenge: headless, it waits forever
  const fallback: Adapter.Decision = paused.phase === "auth"
    ? { _tag: "CancelAuth" }
    : { _tag: "Continue", overrides: Option.none() }
  let changed: Model.ChangedRequest | undefined
  let matched = false
  // The route whose decision the browser refused, which the default then replaces
  let refusedBy = Option.none<Redaction.RoutePattern>()
  for (const route of routes) {
    if (!route.matches(changed?.seen.url ?? paused.request.url)) continue
    matched = true
    // A timeout of the navigation the request belongs to names the route it waits on
    fold.routeAsked(obligation, Option.some(route.pattern))
    const answer = yield* route.ask(obligation, paused, changed)
    // A decision the route made stays named while the browser applies it; one that fell through asked nothing yet
    if (answer._tag === "Decided") fold.pauseDecided(obligation, Option.some(route.pattern), "route")
    else fold.routeAsked(obligation, Option.none())
    if (answer.settled !== undefined) settled.push(answer.settled)
    if (answer._tag === "Fallthrough") {
      if (answer.changed !== undefined) changed = answer.changed
      continue
    }
    if (answer._tag === "Decided") {
      // Kept before it is sent, so a body read the hop's end wakes finds it: the browser doesn't always keep a
      // fulfilled body, nor read one the page cancels, as it does a stylesheet answered with an error status
      const fulfilled = answer.decision._tag === "Fulfill"
      if (answer.decision._tag === "Fulfill") fold.fulfilled(paused.request.hop, Option.some(answer.decision))
      const sent = yield* Effect.exit(adapter.resolve(obligation, answer.decision))
      if (Exit.isSuccess(sent)) return yield* continued(fold, adapter, paused, answer.decision)
      if (fulfilled) fold.fulfilled(paused.request.hop, Option.none())
      // A request that ended has nothing left to decide; one the backend refused a decision for still waits for
      // one, so it gets the default
      const why = refused(sent)
      if (Option.isNone(why)) return
      refusedBy = Option.some(route.pattern)
      const { preset } = route
      const shown = Redaction.describeUrl(paused.request.url, preset)
      yield* logUnhandled(
        `A route's decision for ${shown} couldn't be applied, so it continues: ${Redaction.text(why.value, preset)}`
      ).pipe(Diagnostics.withPreset(preset))
    }
    break
  }
  // Where no route decided, the default is the decision the browser applies
  fold.pauseDecided(obligation, refusedBy, "default")
  if (!matched) return yield* resolve(adapter, obligation, fallback)
  yield* fold.autoResolved(owner, {
    _tag: "PausedRequest",
    request: paused.request,
    decision: "continue",
    at: Adapter.now()
  })
  if (changed !== undefined) {
    const { preset } = changed
    let why: Option.Option<string>
    if (Result.isFailure(changed.decision)) why = Option.some(changed.decision.failure(preset))
    else {
      const sent = yield* Effect.exit(adapter.resolve(obligation, changed.decision.success))
      if (Exit.isSuccess(sent)) return yield* continued(fold, adapter, paused, changed.decision.success)
      why = Option.map(refused(sent), (message) => Redaction.text(message, preset))
    }
    if (Option.isNone(why)) return
    const shown = Redaction.describeUrl(paused.request.url, preset)
    yield* logUnhandled(
      `The changes routes made to ${shown} couldn't be applied, so it continues unchanged: ${why.value}`
    ).pipe(Diagnostics.withPreset(preset))
  }
  yield* resolve(adapter, obligation, fallback)
})
