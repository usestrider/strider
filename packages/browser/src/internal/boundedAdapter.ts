/**
 * The adapter as L1 calls it. Inside an operation, a call ends at the operation's deadline and fails with the
 * operation's `Timeout`. Its commands wait for their replies until that deadline too, in place of
 * `Protocol.CommandTimeout` (`ProtocolClient.CommandDeadline`), so even a command the adapter sends where it can't be
 * interrupted ends on time. Each method is classified once, by what it does to the browser:
 *
 * - a read leaves the record alone, so a read the browser never answers times out `resolving`, unless the operation
 *   observed something first;
 * - a write marks the record sent before it goes, so its `Timeout` says it may have taken effect;
 * - a creation runs in a fiber of its own, which the operation waits for until its deadline; what it makes after
 *   that, or after the operation was interrupted, is closed, by the release of a late reply or once the creation
 *   finishes (CONCEPTS.md §9, resource creation). Its caller acquires through `acquiring`, which makes the wait
 *   interruptible and leaves what is left of an abandoned creation, late replies to its commands included, to the scope
 *   that would have owned what it makes;
 * - a release is cleanup, never bounded by an operation, so a page or context still closes after a deadline passed.
 *
 * A call's `Timeout` says which command the browser didn't answer, unless the operation said what it waits on while
 * the call runs, in the call's own fiber (`Record.waitingOn`), as a navigation does while its command is unanswered:
 * then its hint is what the operation says at the deadline. A sibling call in another fiber keeps its own.
 *
 * A call the browser leaves unanswered at the deadline, whether it timed out or was interrupted once the deadline had
 * passed, is noted on the operation's record with its `Timeout`'s hint, in both presets' renderings where it has them. A `Timeout` the operation builds later, as an
 * action does from what it observed, keeps that hint where it has none of its own.
 *
 * Outside an operation, as in the model's own fibers and finalizers, a call is the adapter's, under
 * `CommandTimeout`. The setup of a new page or worker is such work, but waits for its replies at least until the
 * `newPage` or launch waiting for it stops (`setupWait.ts`).
 *
 * A launch's handshake comes before there is an adapter to wrap; `Launch.byCommandDeadline` gives its commands the
 * launch's deadline.
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Deadline from "../Deadline.ts"
import type * as Dialog from "../Dialog.ts"
import type * as Target from "../Target.ts"
import type * as UserContext from "../UserContext.ts"
import * as Adapter from "./adapter.ts"
import * as Operation from "./operation.ts"
import * as ProtocolClient from "./protocolClient.ts"
import * as SetupWait from "./setupWait.ts"

type Connection = Adapter.AdapterConnection

/** The adapter's methods: its members that are functions returning an effect. */
type Method = {
  [K in keyof Connection]-?: Connection[K] extends (...args: Array<any>) => Effect.Effect<any, any, any> ? K : never
}[keyof Connection]

/** The methods that are cleanup. */
type Release =
  | "releaseNodes"
  | "closing"
  | "releaseAuthenticator"
  | "removeUserContext"
  | "closePage"
  | "releaseHandles"
  | "resetPermissions"

/** What a call does to the browser, and what a `Timeout`'s hint calls it. */
type Kind =
  | { readonly _tag: "Read"; readonly what: string }
  | { readonly _tag: "Write"; readonly what: string }
  | { readonly _tag: "Create"; readonly what: string }

const read = (what: string): Kind => ({ _tag: "Read", what })
const write = (what: string): Kind => ({ _tag: "Write", what })
const release = { _tag: "Release" } as const

/** Every method, classified; a new one doesn't compile until it is. */
const methods: { readonly [K in Method]: K extends Release ? typeof release : Kind } = {
  createUserContext: { _tag: "Create", what: "creating the context" },
  removeUserContext: release,
  createPage: { _tag: "Create", what: "creating the page" },
  closePage: release,
  closing: release,
  viewportSize: read("the configured viewport"),
  activatePage: write("bringing the page forward"),
  collectGarbage: write("the garbage collection"),
  navigate: write("the navigation"),
  reload: write("the reload"),
  traverse: write("the move through history"),
  restored: read("the restored page's frames"),
  realm: read("the document's realm"),
  settled: read("the round trip"),
  announced: read("the new tabs"),
  closeBrowser: write("closing the browser"),
  // A call into the page is a write only as its caller knows: the caller marks one that may change the page
  evaluate: read("the call into the page"),
  releaseHandles: release,
  releaseNodes: release,
  dispatchInput: write("the input"),
  contentFrame: read("the iframe's frame"),
  focusedElement: read("the focused element"),
  geometry: read("the element's geometry"),
  resolve: write("the decision"),
  declare: write("the declaration"),
  screenshot: read("the screenshot"),
  pdf: read("the PDF"),
  pdfStream: read("the PDF"),
  accessibilityTree: read("the accessibility tree"),
  screencast: write("starting the screencast"),
  video: write("starting the video"),
  createAuthenticator: { _tag: "Create", what: "creating the virtual authenticator" },
  releaseAuthenticator: release,
  authenticatorCredentials: read("the virtual authenticator credentials"),
  updateAuthenticator: write("updating the virtual authenticator"),
  cookies: read("the cookie read"),
  setCookies: write("setting the cookies"),
  deleteCookies: write("deleting the cookies"),
  clearCookies: write("clearing the cookies"),
  grantPermissions: write("the grant"),
  resetPermissions: release,
  responseBody: read("the response body"),
  captureRequestBody: read("the request body"),
  requestBody: read("the request body"),
  pausedRequestBody: read("the paused request's body"),
  pausedResponseBody: read("the paused response's body"),
  continuedResponseBody: read("the paused response's body"),
  setInputFiles: write("setting the files"),
  downloadPath: read("the download's path"),
  cancelDownload: write("cancelling the download")
}

/** How what a creation made is closed, when the operation stopped waiting for it. */
const closes = {
  createAuthenticator: (adapter: Connection, ref: Adapter.Authenticator) => adapter.releaseAuthenticator(ref),
  createPage: (adapter: Connection, page: Target.NavigableId) => adapter.closePage(page, { runBeforeUnload: false }),
  createUserContext: (adapter: Connection, context: UserContext.Id) => adapter.removeUserContext(context)
}

/** The adapter as L1 calls it: every method but a release can fail with the operation's `Timeout` too. */
export type Bounded = {
  readonly [K in keyof Connection]: K extends "claims" ? BoundedClaims | undefined : K extends Release ? Connection[K]
  : K extends Method ? Connection[K] extends (...args: infer P) => infer Call ? (
        ...args: P
      ) => Effect.Effect<Effect.Success<Call>, Effect.Error<Call> | Deadline.Timeout, Effect.Services<Call>>
    : never
  : Connection[K]
}

type BoundedClaims = {
  readonly [K in keyof Adapter.Claims]: Adapter.Claims[K] extends (...args: infer P) => infer Call
    ? (...args: P) => Effect.Effect<Effect.Success<Call>, Effect.Error<Call> | Deadline.Timeout>
    : Adapter.Claims[K]
}

/** Whether a call failed because a command got no reply: inside an operation, because its deadline passed. */
export const noReply = (error: unknown): boolean =>
  error instanceof Adapter.AdapterError && error.reason._tag === "Protocol" &&
  error.reason.error.reason._tag === "NoReply"

/** The hint of a call's own `Timeout`, which says which command went unanswered. */
const own = (kind: Kind): Option.Option<string> =>
  Option.some(
    kind._tag === "Read"
      ? `The browser didn't answer ${kind.what} before the deadline`
      : kind._tag === "Write"
      ? `The browser didn't answer ${kind.what} before the deadline; it may have taken effect`
      : `The browser didn't finish ${kind.what} before the deadline; what it makes is closed once it exists`
  )

/** The hint of a call's `Timeout`: what the operation says it waits on (`Record.waitingOn`), or else the call's own. */
const hint = (record: Operation.Record, kind: Kind) => (): Operation.TimeoutHint => record.described(own(kind))

/**
 * `call`, noting on the record when the browser leaves it unanswered at the deadline: when it gets no reply by then,
 * or is interrupted once the deadline has passed, as when the operation's own wait for the deadline ends first. An
 * error the operation builds then, with nothing more specific to say, says what the browser didn't answer.
 */
const noting = <A, E, R>(record: Operation.Record, kind: Kind, call: Effect.Effect<A, E, R>) =>
  call.pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (Exit.isSuccess(exit)) return
        const unanswered = Cause.hasInterrupts(exit.cause)
          ? record.left() <= 0
          : exit.cause.reasons.some((reason) => Cause.isFailReason(reason) && Deadline.isTimeout(reason.error))
        if (unanswered) record.noteUnanswered(hint(record, kind)())
      })
    )
  )

/** What an acquisition gives the creation it waits for (`acquiring`). */
interface Acquirer {
  /** Interruptible again, if the acquisition's caller was. */
  readonly restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Takes over the cleanup of a creation no longer waited for. */
  readonly abandoned: (cleanup: Fiber.Fiber<void>) => Effect.Effect<void>
}

const Acquirer: Context.Reference<Option.Option<Acquirer>> = Context.Reference(
  "@usestrider/browser/internal/BoundedAdapter/Acquirer",
  { defaultValue: () => Option.none() }
)

/**
 * Acquires what `create`, a bounded creation, makes: `own` registers its release and whatever else must hold before an
 * interruption may land. Only the wait for the creation is interruptible, where the caller is: from the moment what it
 * makes is handed back until `own` has finished, nothing interrupts. A creation that is no longer waited for, as one
 * interrupted or past its deadline, has the cleanup of what it makes given to `abandoned`.
 */
export const acquiring = <A, E, R, B, E2, R2>(
  create: Effect.Effect<A, E, R>,
  abandoned: Acquirer["abandoned"],
  own: (made: A) => Effect.Effect<B, E2, R2>
): Effect.Effect<B, E | E2, R | R2> =>
  Effect.uninterruptibleMask((restore) =>
    create.pipe(
      Effect.provideService(Acquirer, Option.some({ restore, abandoned })),
      Effect.flatMap(own)
    )
  )

/** The commands of one creation that were given up on, and the wait until nothing more can come of any. */
const lateCommands = () => {
  let open = 0
  let idle: Deferred.Deferred<void> | undefined
  return {
    add: () => {
      open++
      return () => {
        if (--open > 0 || idle === undefined) return
        Deferred.doneUnsafe(idle, Effect.void)
        idle = undefined
      }
    },
    settled: Effect.suspend(() => open === 0 ? Effect.void : Deferred.await(idle ??= Deferred.makeUnsafe()))
  }
}

/**
 * A creation, bounded: it runs in a fiber of its own, which the operation waits for until its deadline. If the
 * operation stops waiting first, what the creation makes is closed once it exists.
 */
const creating = <A, E, R>(
  record: Operation.Record,
  kind: Kind,
  call: Effect.Effect<A, E, R>,
  close: (made: A) => Effect.Effect<void, unknown>
): Effect.Effect<A, E | Deadline.Timeout, R> =>
  Effect.gen(function*() {
    record.markSent()
    const acquirer = yield* Acquirer
    const abandoned = yield* Deferred.make<void>()
    const late = lateCommands()
    const fiber = yield* Effect.forkDetach(
      call.pipe(
        Effect.provideService(ProtocolClient.CreationAbandoned, Option.some(abandoned)),
        Effect.provideService(ProtocolClient.LateCommands, late)
      )
    )
    const waited = noting(
      record,
      kind,
      record.bound(Operation.answered(record, Fiber.join(fiber)), () => {
        record.noteCleanup({ _tag: "Pending" })
        return hint(record, kind)()
      })
    )
    // Closes what the creation makes. A command of its that got no reply in time may still make something, which the
    // protocol client releases when the reply comes. However the creation or the close ends, the wait goes on to that,
    // and never fails: the scope that waits for it must close
    const cleanup = Fiber.await(fiber).pipe(
      Effect.flatMap((made) =>
        Exit.isSuccess(made) ? Effect.exit(Effect.suspend(() => close(made.value))) : Effect.void
      ),
      Effect.andThen(late.settled)
    )
    // Outside the part that is interruptible, so an interruption that lands as the creation completes still closes it
    return yield* (Option.isSome(acquirer) ? acquirer.value.restore(waited) : waited).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : Effect.sync(() => {
            Deferred.doneUnsafe(abandoned, Effect.void)
            if (Cause.hasInterrupts(exit.cause)) record.noteCleanup({ _tag: "Pending" })
          }).pipe(
            Effect.andThen(Effect.forkDetach(cleanup)),
            Effect.flatMap((running) => Option.isSome(acquirer) ? acquirer.value.abandoned(running) : Effect.void)
          )
      )
    )
  })

/**
 * `call`, whose answer is taken however late it comes, even where the caller has stopped waiting for it: it runs in a
 * fiber of `scope`, apart from the operation, its commands waiting until they are answered or what they were sent to
 * ends, whatever `Protocol.CommandTimeout` is. A call into a realm ends with that realm, which the CDP adapter does only
 * for a call made so (`ProtocolClient.EndsWithRealm`). The caller waits for it as for a read.
 */
export const following = <A, E, R>(
  call: Effect.Effect<A, E, R>,
  what: string,
  scope: Scope.Scope
): Effect.Effect<A, E | Deadline.Timeout, R> =>
  Effect.flatMap(Operation.current, (current) =>
    call.pipe(
      // A deadline, not a floor: an adapter that bounds what follows a reply by the same instant has no limit either
      Effect.provideService(ProtocolClient.CommandDeadline, SetupWait.untilEnded),
      Effect.provideService(ProtocolClient.EndsWithRealm, true),
      Effect.provideService(ProtocolClient.Unanswered, undefined),
      Operation.detached,
      Effect.interruptible,
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.flatMap((fiber) => {
        if (Option.isNone(current)) return Fiber.join(fiber)
        const record = current.value
        const kind = read(what)
        return noting(record, kind, record.bound(Fiber.join(fiber), hint(record, kind)))
      })
    ))

/** The writes that apply an action's input to the page, which a trace captures the action phase of first. */
const appliesInput: ReadonlySet<Method> = new Set<Method>(["dispatchInput", "setInputFiles"])

/** The adapter as L1 calls it, its calls bounded by the operation they run in. */
export const make = (adapter: Connection): Bounded => {
  const bounded: Record<string, unknown> = { ...adapter }
  for (const name of Object.keys(methods) as Array<Method>) {
    const kind = methods[name]
    if (kind._tag === "Release") continue
    const method = adapter[name] as (...args: Array<unknown>) => Effect.Effect<unknown, unknown, unknown>
    const close = name === "createPage" || name === "createUserContext" || name === "createAuthenticator"
      ? closes[name]
      : undefined
    bounded[name] = (...args: Array<unknown>) =>
      Effect.flatMap(Operation.current, (current) => {
        const call = Effect.suspend(() => method(...args))
        if (Option.isNone(current)) return call
        const record = current.value
        // The operation's deadline is its commands'; one that passes it is the operation's Timeout
        const unbounded = call.pipe(
          Effect.provideService(ProtocolClient.CommandDeadline, Option.some(record.budget.at)),
          Effect.mapError((error) => {
            if (!noReply(error)) return error
            if (kind._tag === "Create") record.noteCleanup({ _tag: "Pending" })
            return record.timeout(hint(record, kind)())
          })
        )
        switch (kind._tag) {
          case "Read":
            return noting(record, kind, record.bound(unbounded, hint(record, kind)))
          case "Write":
            return (appliesInput.has(name) ?
              Effect.andThen(Operation.applyingInput, Operation.sending(record)) :
              Operation.sending(record)).pipe(
                Effect.andThen(
                  noting(record, kind, record.bound(Operation.answered(record, unbounded), hint(record, kind)))
                )
              )
          case "Create":
            return creating(record, kind, unbounded, (made) => close!(adapter, made as never))
        }
      })
  }
  if (adapter.claims !== undefined) {
    // Identity and observation are reads; planned handoff dismissal is explicitly a write.
    const claims = adapter.claims
    const bound = <A>(call: Effect.Effect<A, Adapter.AdapterError>, kind: Kind = read("the claim identity")) =>
      Effect.flatMap(Operation.current, (current) => {
        if (Option.isNone(current)) return call
        const record = current.value
        if (kind._tag === "Write") record.markSent()
        return noting(
          record,
          kind,
          record.bound(
            (kind._tag === "Write" ? Operation.answered(record, call) : call).pipe(
              Effect.provideService(ProtocolClient.CommandDeadline, Option.some(record.budget.at)),
              Effect.mapError((error) => noReply(error) ? record.timeout(hint(record, kind)()) : error)
            ),
            hint(record, kind)
          )
        )
      })
    bounded.claims = {
      browser: claims.browser,
      dismiss: (id: Target.NavigableId, prompt: Dialog.PromptId) =>
        bound(claims.dismiss(id, prompt), write("handoff dialog dismissal")),
      dialogs: (id: Target.NavigableId) => bound(claims.dialogs(id)),
      page: (id: Target.NavigableId) => bound(claims.page(id)),
      context: (id: UserContext.Id) => bound(claims.context(id)),
      findPage: (identity: Adapter.ClaimIdentity) => bound(claims.findPage(identity)),
      findContext: (id: string) => bound(claims.findContext(id))
    }
  }
  return bounded as Bounded
}
