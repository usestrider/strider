/** Shared image timing, writer backpressure and bounded finish for native and polled video. */
import type * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Deadline from "../Deadline.ts"
import * as Reason from "../Reason.ts"
import type * as VideoWriter from "../VideoWriter.ts"
import * as Adapter from "./adapter.ts"
import * as Kit from "./adapterKit.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Operation from "./operation.ts"
import * as VideoOptions from "./videoOptions.ts"

export interface Delivery {
  readonly frame: VideoWriter.Frame
  readonly take: Effect.Effect<void>
}

export interface Source {
  readonly frames: Stream.Stream<Delivery, Adapter.AdapterError>
  /** Observed independently of pulls, including when a writer blocks. */
  readonly ended: Effect.Effect<void, Adapter.AdapterError>
  /**
   * A picture of the page now, for a recording that ends before `frames` sent one, or `undefined` when the source
   * has ended. It is then the recording's only picture: a frame from `frames` that arrives while it is being taken
   * can be an older one, and is written only if there is no still. A still that fails with the loss of the connection
   * or the model writes no such frame: the recording fails with that error. Without `still`, `frames` is awaited.
   */
  readonly still?: Effect.Effect<VideoWriter.Frame | undefined, Adapter.AdapterError> | undefined
}

export const record = Effect.fnUntraced(function*(
  source: Effect.Effect<Source, Adapter.AdapterError, Scope.Scope>,
  writer: VideoWriter.VideoWriter,
  directory: string,
  /** The file's size and frame rate; without a size, the first image's fitted into 800 by 800; variable-rate when not given. */
  output?: {
    readonly size: Option.Option<{ readonly width: number; readonly height: number }>
    readonly fps: Option.Option<number>
  } | undefined
) {
  const clock = yield* BrowserClock.CurrentClock
  // The writer's finish is bounded so a hung writer can't hang scope close; how long it may take is the caller's.
  const finishBudget = yield* Deadline.DefaultBudget
  const started = clock.now()
  let stopped = started
  const scope = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
  const sourceScope = yield* Scope.fork(scope)
  const { frames, ended: termination, still } = yield* source.pipe(
    Scope.provide(sourceScope),
    Effect.onError(() => Scope.close(sourceScope, Exit.void))
  )
  const input = yield* Queue.bounded<
    { readonly frame: VideoWriter.Frame; readonly accept: Effect.Effect<void> },
    Cause.Done
  >(1)
  const first = Deferred.makeUnsafe<VideoWriter.Frame | undefined, Adapter.AdapterError>()
  const ended = Deferred.makeUnsafe<void, Adapter.AdapterError>()
  const result = Deferred.makeUnsafe<string, Adapter.AdapterError>()
  const backendFailure = (hint: string) =>
    new Adapter.AdapterError({
      reason: new Reason.BackendFailure({ kind: "Rejected", method: "VideoWriter.write", hint })
    })
  let stopping = false
  const end = Effect.sync(() => {
    if (!stopping) {
      stopping = true
      stopped = clock.now()
    }
    useSpare()
    Deferred.doneUnsafe(first, Effect.succeed(undefined))
    Deferred.doneUnsafe(ended, Effect.void)
  })
  let latest: VideoWriter.Frame | undefined
  /** Whether the recording stopped with no frame and its source's still is to be its picture. */
  let awaitingStill = false
  /** The newest frame received since then, written only if there is no still. */
  let spare: VideoWriter.Frame | undefined
  const timed = (frame: VideoWriter.Frame): VideoWriter.Frame => {
    const at = Math.max(latest?.at ?? 0, frame.at - started)
    // An image obtained after the recording stopped, while waiting for its first, shows the page at stop: the
    // capture's latency is not recording time.
    return { ...frame, at: stopping ? Math.min(at, stopped - started) : at }
  }
  // Without a still, the spare frame is the first picture, ahead of whatever the caller would settle `first` with.
  const useSpare = () => {
    if (spare === undefined || latest !== undefined || Deferred.isDoneUnsafe(first)) return
    latest = timed(spare)
    Queue.offerUnsafe(input, { frame: latest, accept: Effect.void })
    Deferred.doneUnsafe(first, Effect.succeed(spare))
  }
  const deliver = Effect.fnUntraced(function*(delivery: Delivery) {
    const accepted = Deferred.makeUnsafe<void>()
    latest = timed(delivery.frame)
    yield* Queue.offer(input, {
      frame: latest,
      accept: delivery.take.pipe(Effect.andThen(Deferred.succeed(accepted, undefined)), Effect.asVoid)
    })
    Deferred.doneUnsafe(first, Effect.succeed(delivery.frame))
    yield* Deferred.await(accepted)
  })
  yield* frames.pipe(
    // Once the still is awaited, a frame is taken at once, so it holds up no other consumer of the source.
    Stream.runForEach((delivery) =>
      Effect.suspend(() => {
        if (!awaitingStill) return deliver(delivery)
        spare = delivery.frame
        return delivery.take
      })
    ),
    Effect.catch((error) =>
      Effect.sync(() => {
        Deferred.doneUnsafe(first, Effect.fail(error))
        Deferred.doneUnsafe(ended, Effect.fail(error))
      })
    ),
    Effect.ensuring(end),
    Operation.detached,
    Effect.forkIn(sourceScope)
  )
  // Observe the session separately: a blocked writer may prevent the frame consumer from pulling again.
  yield* termination.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        Deferred.doneUnsafe(first, Effect.fail(error))
        Deferred.doneUnsafe(ended, Effect.fail(error))
      })
    ),
    Effect.andThen(end),
    Effect.raceFirst(Deferred.await(result).pipe(Effect.ignore)),
    Operation.detached,
    Effect.forkIn(scope)
  )
  const running = yield* Effect.gen(function*() {
    const initial = yield* Deferred.await(first)
    if (initial === undefined) {
      return yield* Effect.fail(backendFailure("The recording ended before receiving a frame; no writer was started"))
    }
    const path = `${directory}/strider-${crypto.randomUUID()}.webm`
    const finishing = Effect.gen(function*() {
      yield* Deferred.await(ended)
      if (latest !== undefined) {
        yield* Queue.offer(input, {
          frame: { ...latest, at: Math.max(latest.at, stopped - started) },
          accept: Effect.void
        })
      }
    }).pipe(
      Effect.catch((error) => Deferred.fail(ended, error).pipe(Effect.asVoid)),
      Effect.ensuring(Queue.end(input)),
      Effect.forkScoped
    )
    return yield* Effect.scoped(Effect.gen(function*() {
      yield* finishing
      let firstFrame = true
      return yield* writer.write(
        Stream.fromEffectRepeat(Queue.take(input)).pipe(
          Stream.flatMap(({ frame, accept }) => {
            const initial = firstFrame
            firstFrame = false
            const original = Stream.fromEffect(Effect.as(accept, frame))
            // A synthetic boundary picture does not take the original source delivery.
            return initial && frame.at > 0
              ? Stream.concat(Stream.make({ ...frame, at: 0 }), original)
              : original
          })
        ),
        {
          path,
          ...(output === undefined
            ? { width: initial.width, height: initial.height }
            : Option.getOrElse(output.size, () => VideoOptions.defaultSize(initial))),
          ...(output !== undefined && Option.isSome(output.fps) ? { fps: output.fps.value } : {})
        }
      ).pipe(
        Effect.mapError((error) => backendFailure(error.message)),
        Effect.raceFirst(
          Deferred.await(ended).pipe(
            Effect.andThen(clock.sleep(Duration.toMillis(finishBudget))),
            Effect.andThen(
              Effect.fail(backendFailure(`The writer did not finish within ${Duration.format(finishBudget)}`))
            )
          )
        ),
        Effect.tap(() =>
          Effect.flatMap(
            Deferred.poll(ended),
            (termination) => Option.isSome(termination) ? termination.value : Effect.void
          )
        )
      )
    }))
  }).pipe(
    Effect.ensuring(Scope.close(sourceScope, Exit.void)),
    Effect.exit,
    Effect.flatMap((exit) => Deferred.done(result, exit)),
    Operation.detached,
    Effect.interruptible,
    Effect.forkIn(scope)
  )
  // A recording that ends before its first image while its source is still live gets one before it gives up: a
  // static page paints none on its own, and a capture already in flight completes. The source's still, where it has
  // one, is taken now and is the picture: it draws the page, while a frame arriving meanwhile can be a copy of what
  // was on screen before the page painted. The wait is bounded by the finish budget, and such a frame is used only
  // when there's no still.
  const firstImage = Effect.suspend(() => {
    if (stopping) return Effect.void
    stopping = true
    stopped = clock.now()
    return Effect.gen(function*() {
      if (still !== undefined && latest === undefined) {
        awaitingStill = true
        yield* still.pipe(
          Effect.flatMap((frame) =>
            Effect.suspend(() => {
              if (frame === undefined) {
                useSpare()
                Deferred.doneUnsafe(first, Effect.succeed(undefined))
                return Effect.void
              }
              return latest === undefined ? deliver({ frame, take: Effect.void }) : Effect.void
            })
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              // A loss fails the recording. This can be heard here before `ended` fails, so it is read off the error.
              if (!(error.reason._tag === "Protocol" && Kit.isLost(error.reason.error))) useSpare()
              Deferred.doneUnsafe(first, Effect.fail(error))
            })
          ),
          Operation.detached,
          Effect.forkIn(sourceScope)
        )
      }
      yield* Deferred.await(first).pipe(
        Effect.ignore,
        Effect.raceFirst(
          clock.sleep(Duration.toMillis(finishBudget)).pipe(
            Effect.andThen(Effect.sync(() => {
              useSpare()
              Deferred.doneUnsafe(
                first,
                Effect.fail(
                  backendFailure(
                    `The recording ended before receiving a frame, and none arrived within ${
                      Duration.format(finishBudget)
                    }; no writer was started`
                  )
                )
              )
            }))
          )
        )
      )
    })
  })
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      yield* firstImage
      yield* end
      yield* Scope.close(sourceScope, Exit.void)
      yield* Fiber.await(running)
      yield* Scope.close(scope, Exit.void)
    }).pipe(Operation.detached)
  )
  return Deferred.await(result)
})
