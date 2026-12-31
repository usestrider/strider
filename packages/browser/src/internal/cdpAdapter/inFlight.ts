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
import { type KeptBody, type RequestEntry, requestKey, type State, type TargetEntry, type WorkerBody } from "./state.ts"

/** The types whose bytes the renderer reads from its resource cache, whatever it buffered for the network domain. */
const cachedTypes: ReadonlySet<string> = new Set(["script", "stylesheet", "image", "font"])

const lost: WorkerBody = { _tag: "Lost" }

const decode = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0))

const drop = (kept: KeptBody) => {
  kept.buffered = undefined
  kept.chunks = []
  for (const event of kept.early) event.chunk = undefined
  kept.dropped = true
}

/** The bytes `Network.dataReceived` has reported for the hop, whether or not they are kept. */
const reported = (kept: KeptBody) =>
  kept.early.reduce((total, event) => total + event.length, kept.before + kept.lacking + kept.carried)

/** What the body is known to be at least. */
const size = (kept: KeptBody) => Math.max(reported(kept), (kept.bufferedLength ?? 0) + kept.carried)

/** Keeps at most the limit of a body's bytes: one over it is dropped, and only counted from then on. */
const bounded = (kept: KeptBody) => {
  if (size(kept) > kept.limit) drop(kept)
}

const empty = (limit: number, beforeSwitch: boolean, counted: boolean, before: number): KeptBody => ({
  limit,
  beforeSwitch,
  counted,
  moved: false,
  replyAt: undefined,
  buffered: undefined,
  bufferedLength: undefined,
  chunks: [],
  early: [],
  before,
  carried: 0,
  lacking: 0,
  dropped: false,
  freed: false,
  finishedBefore: false,
  replied: Deferred.makeUnsafe<void>(),
  read: undefined
})

/**
 * Sorts a chunk by whether the renderer sent it before its reply, whose bytes hold it already, or after, when only the
 * chunk itself has them.
 */
const place = (kept: KeptBody, replyAt: number, { at, length, chunk }: KeptBody["early"][number]) => {
  if (at < replyAt) kept.before += length
  else if (chunk === undefined) {
    // Dropped bytes count as carried: they came with their chunk
    if (kept.dropped) kept.carried += length
    else kept.lacking += length
  } else {
    kept.carried += length
    kept.chunks.push(chunk)
  }
}

/**
 * Starts writing `Network.streamResourceContent` for a request, and keeping what it returns. What it returns completes
 * once the command is written: its reply isn't waited for, since a navigation with no response yet answers only as it
 * commits.
 */
const send = (state: State, request: RequestEntry, kept: KeptBody): Effect.Effect<void> => {
  const written = Deferred.makeUnsafe<void>()
  const session = (request.responder ?? request.target).session
  const answered = Effect.scoped(Effect.gen(function*() {
    const scope = yield* Effect.scope
    const reply = yield* session.start(
      Network.streamResourceContent({ requestId: request.requestId as Network.RequestId }),
      scope
    ).pipe(Effect.ensuring(Deferred.done(written, Exit.void)))
    const { received, result } = yield* reply
    const buffered = decode(result.bufferedData)
    kept.replyAt = received
    kept.bufferedLength = buffered.length
    if (!kept.dropped) kept.buffered = buffered
    for (const event of kept.early.splice(0)) place(kept, received, event)
    bounded(kept)
  })).pipe(
    Effect.catchIf(
      (error) =>
        Protocol.isProtocolError(error) && error.reason._tag === "Rejected" &&
        /already finished/i.test(error.reason.description),
      () =>
        Effect.sync(() => {
          kept.finishedBefore = true
        })
    )
  )
  state.buffer.start(
    answered.pipe(
      Effect.raceFirst(Deferred.await(request.keeping!)),
      Effect.ensuring(Effect.andThen(
        Deferred.done(written, Exit.void),
        Deferred.done(kept.replied, Exit.void)
      ))
    )
  )
  return Deferred.await(written)
}

/**
 * Has a request's chunks folded (`eventScopes`) until it ends or is forgotten. A request that fails has no body, so its
 * bytes go then.
 */
const counting = (state: State, request: RequestEntry) => {
  if (request.keeping !== undefined) return
  const forgotten = request.keeping = Deferred.makeUnsafe<void>()
  const session = (request.responder ?? request.target).session
  state.streaming.set(session, (state.streaming.get(session) ?? 0) + 1)
  state.buffer.start(
    Deferred.await(request.finished).pipe(
      Effect.catch(() =>
        Effect.sync(() => {
          if (request.kept !== undefined) drop(request.kept)
        })
      ),
      Effect.raceFirst(Deferred.await(forgotten)),
      Effect.andThen(Effect.sync(() => {
        const count = (state.streaming.get(session) ?? 1) - 1
        if (count === 0) state.streaming.delete(session)
        else state.streaming.set(session, count)
      }))
    )
  )
}

/**
 * Starts keeping a request's body, all at once: the kept body, the count of its chunks with what gives it back, and the
 * command, so none is left without the others however the caller ends. What it returns completes once the command is
 * written. A body freed before its response came starts afresh: none of its bytes have gone by. `beforeSwitch` says the
 * command is written before the one that stops the renderer's buffer.
 */
export const keep = (
  state: State,
  request: RequestEntry,
  limit: number,
  beforeSwitch: boolean
): Effect.Effect<void> => {
  if (
    (request.kept !== undefined && !(request.kept.freed && request.responseStatus === undefined)) ||
    request.workerBody !== undefined || Deferred.isDoneUnsafe(request.finished) ||
    request.resourceType === "eventSource" || request.resourceType === "webSocket"
  ) return Effect.void
  // Before its response, every byte is still to be reported
  const kept = request.kept = empty(
    limit,
    beforeSwitch,
    request.responseStatus === undefined,
    request.receivedBytes ?? 0
  )
  counting(state, request)
  return send(state, request, kept)
}

/**
 * Keeps the bodies of a target's requests under way whose readers can still come: those whose response hasn't been
 * reported, and, on a page whose bodies are streamed, all of them. Each is decided and kept as its turn comes.
 */
export const keepUnderWay = (
  state: State,
  target: TargetEntry,
  limit: number,
  streamed: boolean
): Effect.Effect<void> =>
  Effect.suspend(() =>
    Effect.forEach(Array.from(state.requests.values()), (request) =>
      Effect.suspend(() => {
        if ((request.responder ?? request.target) !== target) return Effect.void
        // One forgotten while an earlier command was written: no later event would end what keeping it starts
        if (state.requests.get(requestKey(request.target, request.requestId)) !== request) return Effect.void
        // Where some of its bytes may have passed the renderer's buffer by, streaming it would keep only the rest:
        // Chromium's own read is left to answer
        const missed = request.unbuffered === true && request.responseStatus !== undefined
        const delivered = request.responseStatus !== undefined && request.held === undefined
        return !missed && (streamed || !delivered)
          // Where no write has stopped the buffer, this command is written before the one that does
          ? keep(state, request, limit, target.unbuffering !== true)
          : Effect.void
      }), { discard: true })
  )

/** Marks what a write that stops the renderer's buffer passes by, as it is written. */
export const unbuffer = (state: State, target: TargetEntry) => {
  target.unbuffering = true
  for (const request of state.requests.values()) {
    if ((request.responder ?? request.target) === target) request.unbuffered = true
  }
}

/** Streams a kept request's new hop again: a redirect's is a resource of its own in the renderer. */
export const redirected = (state: State, request: RequestEntry) => {
  const before = request.kept
  if (before === undefined) return
  // With no collection left, the new hop is read as any other
  if (before.freed) {
    request.kept = undefined
    return
  }
  // Whenever its first hop was streamed, this command comes after the switch
  const kept = request.kept = empty(before.limit, false, true, 0)
  state.buffer.start(send(state, request, kept))
}

export const received = (
  kept: KeptBody,
  at: number,
  params: { readonly data?: string | undefined; readonly dataLength: number }
) => {
  const chunk = params.data === undefined || kept.dropped ? undefined : decode(params.data)
  const event = { at, length: chunk?.length ?? params.dataLength, chunk }
  if (kept.replyAt === undefined) kept.early.push(event)
  else place(kept, kept.replyAt, event)
  bounded(kept)
}

/** Gives back what a request holds as it is forgotten without having ended. */
export const forget = (request: RequestEntry) => {
  if (request.keeping === undefined) return
  Deferred.doneUnsafe(request.keeping, Effect.void)
  if (request.kept !== undefined) drop(request.kept)
  request.kept = undefined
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
  /** Whether the reply and the chunks since are known to hold every byte reported. */
  const covered = () =>
    kept.bufferedLength !== undefined && !kept.moved && kept.lacking === 0 && kept.bufferedLength >= kept.before
  const overLimit = (bytes: number): WorkerBody => ({ _tag: "OverLimit", bytes, limit: kept.limit })
  /**
   * No path returns a body that may be short. Each `Read` is whole because:
   *
   * - **The kept bytes** (`covered`): the reply's buffer holds at least every byte reported before it, and each chunk
   *   reported after it carried its data. Before the reply, the renderer's buffer had every byte until it stopped, and
   *   what came after that was reported, so a buffer that stopped short of them is shorter than the count. A request
   *   whose bytes passed the buffer by unreported isn't streamed at all (`keepUnderWay`), and one kept before its
   *   response, as after a release or on a redirect's hop, has had every chunk reported to it.
   * - **A type the renderer reads from its resource cache**, under status 400: Chromium's answer comes from the cached
   *   resource, not from what it buffered for the network domain, so when it was streamed doesn't matter.
   * - **A stream refused as already finished**, written before the switch: the renderer handled it before it stopped
   *   buffering, and the load had ended by then, so its copy was complete. A command written after the switch, as for a
   *   request that starts during it or a redirect's hop, proves nothing of the sort. Its length isn't compared, since
   *   text that isn't UTF-8 reads back at another length.
   * - **The counted length**: every byte of the hop was reported (`counted`), and Chromium's answer has that many. A
   *   copy that stopped early has fewer.
   */
  const settle = (answer: Uint8Array | undefined): WorkerBody => {
    if (kept.freed) return lost
    if (size(kept) > kept.limit) return overLimit(size(kept))
    if (!cached && covered()) {
      // Bytes dropped at a smaller limit are gone, though the body fits the present one
      return kept.dropped ? lost : { _tag: "Read", bytes: whole(kept, kept.buffered!) }
    }
    if (
      answer !== undefined &&
      (cached ||
        (!kept.moved &&
          ((kept.beforeSwitch && kept.finishedBefore) || (kept.counted && answer.length === reported(kept)))))
    ) {
      return answer.length > kept.limit ? overLimit(answer.length) : { _tag: "Read", bytes: answer }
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

/** Bounds the bytes kept for a page's or worker's requests by the largest collection now covering it. */
export const limit = (state: State, target: TargetEntry, bytes: number) => {
  for (const request of state.hops.values()) {
    const kept = request.kept
    // A body already settled keeps what it was settled as
    if (kept === undefined || kept.read !== undefined || (request.responder ?? request.target) !== target) continue
    kept.limit = bytes
    bounded(kept)
  }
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
