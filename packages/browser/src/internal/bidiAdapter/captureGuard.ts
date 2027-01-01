/**
 * A screenshot bound to its page's main document on BiDi. Firefox answers a capture whose page commits another
 * document before the reply with a rejection, or with an image of either document, so a capture fails as
 * `CaptureInvalidated` once a replacement is folded that was received before its native reply.
 */
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as L1Page from "../../Page.ts"
import type * as L1Target from "../../Target.ts"
import * as Adapter from "../adapter.ts"
import * as ProtocolClient from "../protocolClient.ts"
import { type CaptureGuard, navigableById, type State } from "./state.ts"

const CurrentReply = Context.Reference<((received: number) => void) | undefined>(
  "strider/internal/bidiAdapter/captureReply",
  { defaultValue: () => undefined }
)

/** The native capture command, whose reply's receipt ends what a replacement can invalidate. */
export const native = <A, E, R>(command: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(CurrentReply, (reply) => Effect.provideService(command, ProtocolClient.ReplyReceived, reply))

const CurrentReopen = Context.Reference<() => void>("strider/internal/bidiAdapter/captureReopen", {
  defaultValue: () => () => undefined
})

/**
 * Binds the capture to its document again after a native reply that turned out not to be its last: a replacement
 * received since that reply invalidates it, as one received before the next reply will.
 */
export const reopen: Effect.Effect<void> = Effect.flatMap(CurrentReopen, (run) => Effect.sync(run))

/** Checks each guarded capture against its page's document, after the fold handled an event received at `received`. */
export const observe = (state: State, received: number) => {
  for (const guard of state.captures) {
    const document = state.navigablesById.get(guard.page)?.document
    if (document !== undefined && document.id !== guard.document) guard.replaced(document.id, received)
  }
}

/** Runs a capture, its preparation included, bound to the page's main document as the event worker knows it. */
export const guard = <A, E, R>(
  state: State,
  id: L1Target.NavigableId,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | Adapter.AdapterError, R> =>
  Effect.gen(function*() {
    const page = (yield* navigableById(state, id)).page
    const invalidated = yield* Deferred.make<never, Adapter.AdapterError>()
    let reply: number | undefined
    let failure: Adapter.AdapterError | undefined
    // A replacement received after the reply, which counts only if the capture reopens
    let later: Adapter.AdapterError | undefined
    const invalidate = (error: Adapter.AdapterError) => {
      failure = error
      Deferred.doneUnsafe(invalidated, Effect.fail(error))
    }
    let registration!: CaptureGuard
    const acquire = state.control.run(Effect.sync(() => {
      registration = {
        page: page.id,
        document: page.document?.id,
        replaced: (replacement, received) => {
          if (failure !== undefined || registration.document === undefined) return
          const error = new Adapter.AdapterError({
            reason: new L1Page.CaptureInvalidated({
              document: registration.document,
              replacement,
              hint:
                "Navigation replaced the screenshot's document; no retry or repair is attempted, and a dispatched Firefox capture is not canceled"
            })
          })
          if (reply !== undefined && reply < received) later ??= error
          else invalidate(error)
        }
      }
      state.captures.add(registration)
    }))
    // A reply resumes its command only once the events received before it are folded, so a replacement that
    // precedes the native reply has set `failure` by the time the capture returns or fails.
    const settled = effect.pipe(
      Effect.provideService(CurrentReply, (received: number) => {
        reply = received
      }),
      Effect.provideService(CurrentReopen, () => {
        reply = undefined
        if (later !== undefined && failure === undefined) invalidate(later)
      }),
      Effect.tap(() => failure === undefined ? Effect.void : Effect.fail(failure)),
      Effect.catch((error) => failure !== undefined && replaceable(error) ? Effect.fail(failure) : Effect.fail(error))
    )
    return yield* Effect.acquireUseRelease(
      acquire,
      () => settled.pipe(Effect.raceFirst(Deferred.await(invalidated))),
      () =>
        Effect.sync(() => {
          state.captures.delete(registration)
        })
    )
  })

// Only a terminal reply from the browser gives way: a closed page, a lost session or a deadline keeps its error.
const replaceable = (error: unknown) => {
  if (!(error instanceof Adapter.AdapterError)) return false
  const reason = error.reason
  return reason._tag === "Unsupported" || (reason._tag === "Protocol" &&
    (reason.error.reason._tag === "Rejected" || reason.error.reason._tag === "Decode"))
}
