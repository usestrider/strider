/**
 * The bodies of requests under way as Chromium starts keeping bodies in the browser
 * (`Network.configureDurableMessages`). From then on the renderer buffers no more bytes, and a request whose load
 * started before has no copy in the browser, so `Network.getResponseBody` finds nothing, or only the start. Each such
 * request is streamed (`Network.streamResourceContent`) from before the switch, and its bytes kept here.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Network from "../../cdp/Network.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Kit from "../adapterKit.ts"
import type { KeptBody, RequestEntry, State, TargetEntry, WorkerBody } from "./state.ts"

/** The types whose bytes the renderer reads from its resource cache, whatever it buffered for the network domain. */
const cachedTypes: ReadonlySet<string> = new Set(["script", "stylesheet", "image", "font"])

const lost: WorkerBody = { _tag: "Lost" }

const decode = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0))

const drop = (kept: KeptBody) => {
  kept.buffered = kept.buffered === undefined ? undefined : new Uint8Array()
  kept.chunks = []
}

/** Keeps at most the limit of a body's bytes: one over it is dropped, and only counted from then on. */
const bounded = (kept: KeptBody) => {
  if (kept.received <= kept.limit) return
  kept.over = true
  drop(kept)
}

const empty = (limit: number, partial: boolean): KeptBody => ({
  limit,
  buffered: undefined,
  chunks: [],
  received: 0,
  partial,
  over: false,
  freed: false,
  finishedBefore: false,
  replied: Deferred.makeUnsafe<void>(),
  read: undefined
})

/**
 * Writes `Network.streamResourceContent` for a request and keeps what it returns. The effect completes once the
 * command is written: its reply isn't waited for, since a navigation with no response yet answers only as it commits.
 */
const send = (state: State, request: RequestEntry, kept: KeptBody): Effect.Effect<void> => {
  const written = Deferred.makeUnsafe<void>()
  const session = (request.responder ?? request.target).session
  state.buffer.start(
    Effect.scoped(Effect.gen(function*() {
      const scope = yield* Effect.scope
      const reply = yield* session.start(
        Network.streamResourceContent({ requestId: request.requestId as Network.RequestId }),
        scope
      ).pipe(Effect.ensuring(Deferred.done(written, Exit.void)))
      const { result } = yield* reply
      const buffered = decode(result.bufferedData)
      kept.buffered = buffered
      kept.received += buffered.length
      if (kept.over || kept.freed) drop(kept)
      else bounded(kept)
    })).pipe(
      Effect.catchIf(
        (error) =>
          Protocol.isProtocolError(error) && error.reason._tag === "Rejected" &&
          /already finished/i.test(error.reason.description),
        () =>
          Effect.sync(() => {
            kept.finishedBefore = true
          })
      ),
      Effect.ensuring(Effect.andThen(
        Deferred.done(written, Exit.void),
        Deferred.done(kept.replied, Exit.void)
      ))
    )
  )
  return Deferred.await(written)
}

/** Starts keeping a request's body, and returns once the command for it is written. */
export const keep = (state: State, request: RequestEntry, limit: number): Effect.Effect<void> => {
  if (
    request.kept !== undefined || request.workerBody !== undefined || Deferred.isDoneUnsafe(request.finished) ||
    request.resourceType === "eventSource" || request.resourceType === "webSocket"
  ) return Effect.void
  // A reader that has streamed it took what the renderer had buffered, so what's left to keep isn't the whole
  const taken = request.streamed === true
  const kept = request.kept = empty(limit, taken)
  if (taken) {
    Deferred.doneUnsafe(kept.replied, Effect.void)
    return Effect.void
  }
  // Its chunks are folded until it ends (`eventScopes`)
  const session = (request.responder ?? request.target).session
  state.streaming.set(session, (state.streaming.get(session) ?? 0) + 1)
  state.buffer.start(
    Effect.exit(Deferred.await(request.finished)).pipe(Effect.andThen(Effect.sync(() => {
      const count = (state.streaming.get(session) ?? 1) - 1
      if (count === 0) state.streaming.delete(session)
      else state.streaming.set(session, count)
    })))
  )
  return send(state, request, kept)
}

/**
 * Keeps the bodies of a target's requests under way whose readers can still come: those whose response hasn't been
 * reported, and, on a page whose bodies are streamed, all of them.
 */
export const keepUnderWay = (
  state: State,
  target: TargetEntry,
  limit: number,
  streamed: boolean
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const writes: Array<Effect.Effect<void>> = []
    for (const request of state.requests.values()) {
      if ((request.responder ?? request.target) !== target) continue
      // Where some of its bytes may have passed the renderer's buffer by, streaming it would keep only the rest:
      // Chromium's own read is left to answer
      const missed = request.unbuffered === true && request.responseStatus !== undefined
      const reported = request.responseStatus !== undefined && request.held === undefined
      if (!missed && (streamed || !reported)) writes.push(keep(state, request, limit))
      request.unbuffered = true
    }
    return Effect.all(writes, { discard: true })
  })

/** Streams a kept request's new hop again: a redirect's is a resource of its own in the renderer. */
export const redirected = (state: State, request: RequestEntry) => {
  const before = request.kept
  if (before === undefined) return
  const kept = request.kept = empty(before.limit, false)
  state.buffer.later(send(state, request, kept))
}

export const received = (
  kept: KeptBody,
  params: { readonly data?: string | undefined; readonly dataLength: number }
) => {
  if (params.data !== undefined) {
    const chunk = decode(params.data)
    kept.received += chunk.length
    if (!kept.over && !kept.freed) kept.chunks.push(chunk)
    bounded(kept)
  } else if (kept.buffered !== undefined && params.dataLength > 0) {
    // A chunk after the reply that came without its bytes
    kept.partial = true
    kept.received += params.dataLength
  }
}

const whole = (kept: KeptBody, buffered: Uint8Array): Uint8Array => {
  const parts = [buffered, ...kept.chunks]
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  return bytes
}

/**
 * Settles what a kept request's body is, as it finishes loading. Chromium's own copy is asked for now, where it may be
 * needed, since the next commit can drop it, and is used only where it is known to be whole.
 */
export const finished = (state: State, request: RequestEntry) => {
  const kept = request.kept
  if (kept === undefined) return
  const read = Deferred.makeUnsafe<WorkerBody>()
  kept.read = read
  const cached = cachedTypes.has(request.resourceType) && (request.responseStatus ?? 0) < 400
  const covered = () => kept.buffered !== undefined && !kept.partial && !kept.freed
  const settle = (answer: Uint8Array | undefined): WorkerBody => {
    if (kept.freed) return lost
    if (!cached && covered()) {
      return kept.over
        ? { _tag: "OverLimit", bytes: kept.received, limit: kept.limit }
        : { _tag: "Read", bytes: whole(kept, kept.buffered!) }
    }
    if (
      answer !== undefined &&
      (cached || kept.finishedBefore || (!kept.partial && answer.length === kept.received))
    ) {
      return answer.length > kept.limit
        ? { _tag: "OverLimit", bytes: answer.length, limit: kept.limit }
        : { _tag: "Read", bytes: answer }
    }
    return lost
  }
  const session = (request.responder ?? request.target).session
  state.buffer.start(
    Effect.gen(function*() {
      const answer = !cached && covered()
        ? undefined
        : yield* Network.getResponseBody({ requestId: request.requestId as Network.RequestId }).pipe(
          Protocol.on(session),
          Effect.flatMap(({ base64Encoded, body }) => Kit.bodyBytes(body, base64Encoded, "Network.getResponseBody")),
          Effect.orElseSucceed(() => undefined)
        )
      yield* Deferred.await(kept.replied)
      const body = settle(answer)
      drop(kept)
      yield* Deferred.succeed(read, body)
    }).pipe(Effect.onExit(() => Deferred.succeed(read, lost)))
  )
}

/** Frees the bytes kept for a page's or worker's requests, once no collection covers it. */
export const free = (state: State, target: TargetEntry) => {
  for (const request of state.hops.values()) {
    const kept = request.kept
    if (kept === undefined || (request.responder ?? request.target) !== target) continue
    kept.freed = true
    drop(kept)
    if (kept.read === undefined) continue
    kept.read = Deferred.makeUnsafe<WorkerBody>()
    Deferred.doneUnsafe(kept.read, Effect.succeed(lost))
  }
}
