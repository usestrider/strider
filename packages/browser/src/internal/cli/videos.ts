/**
 * The recordings `strider video` starts (CLI.md): at most one a page, each in a scope the session holds, so it goes
 * on between commands. A recording ends once, at the first of `video stop`, its page's close or release, and the
 * session's end, and what finishes its file runs apart from the command that asked, so interrupting that command
 * doesn't cut the file short. One that ended with no `video stop` waiting for it is kept until one asks, by the name
 * its page had.
 */
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Operation from "../operation.ts"

/** A recording that can't start or stop as asked. */
export class VideoRefused extends Data.TaggedError("InvalidInput")<{ readonly message: string }> {}

interface Recording {
  /** Its page's name, as the session last gave it. */
  name: string
  readonly path: string
  readonly scope: Scope.Closeable
  /** The finished file's path, to run once the scope has closed; none while the recording is starting. */
  file: Effect.Effect<string, unknown> | undefined
  ending: boolean
  readonly done: Deferred.Deferred<string, unknown>
}

/** A recording that the session's end finished, or that had ended with no one asking for its file. */
export interface Finished {
  readonly name: string
  readonly path: string
  readonly exit: Exit.Exit<string, unknown>
}

export interface Videos {
  /** Starts recording a page: `record` acquires the recording and gives its file, finished once the scope closes. */
  readonly start: <E>(options: {
    readonly name: string
    readonly page: { readonly id: string; readonly closed: Effect.Effect<unknown> }
    readonly path: string
    readonly record: Effect.Effect<Effect.Effect<string, unknown>, E, Scope.Scope>
  }) => Effect.Effect<void, E | VideoRefused>
  /** Ends the recording of the page with this name, and this id while it's open, and gives its finished file. */
  readonly stop: (name: string, page: string | undefined) => Effect.Effect<string, unknown>
  /** Ends a page's recording, if it has one, as when the session gives up the page. */
  readonly ended: (page: string) => Effect.Effect<void>
  /** Takes a page's new name. */
  readonly renamed: (page: string, name: string) => void
  /** Ends every recording and waits for its file; none starts after. */
  readonly finish: Effect.Effect<void>
  /** What `finish` finished. */
  readonly finished: ReadonlyArray<Finished>
}

/** The recordings of a session whose scope is `owner`. */
export const make = (owner: Scope.Scope): Videos => {
  const recordings = new Map<string, Recording>()
  const finished: Array<Finished> = []
  let stopping = false
  const refuse = (message: string) => Effect.fail(new VideoRefused({ message }))

  /** Ends a recording, unless it's ending already, without waiting for its file. */
  const end = (recording: Recording, file: Effect.Effect<string, unknown>) =>
    Effect.suspend(() => {
      if (recording.ending) return Effect.void
      recording.ending = true
      return Scope.close(recording.scope, Exit.void).pipe(
        Effect.andThen(file),
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(recording.done, exit)),
        Operation.detached,
        Effect.forkIn(owner),
        Effect.asVoid
      )
    }).pipe(Effect.uninterruptible)

  return {
    start: ({ name, page, path, record }) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          if (stopping) return yield* refuse("The session is stopping, so it records no more")
          const current = recordings.get(page.id)
          if (current !== undefined && !(current.ending && Deferred.isDoneUnsafe(current.done))) {
            return yield* refuse(
              current.ending
                ? `The last video of ${name} is still being written to ${current.path}`
                : `${name} is already being recorded to ${current.path}; strider video stop finishes it`
            )
          }
          const other = [...recordings.values()].find((each) => each.path === path && !Deferred.isDoneUnsafe(each.done))
          if (other !== undefined) {
            return yield* refuse(`${other.name} is being recorded to ${path}; give another --path`)
          }
          // Held from here, so a second start, at once, finds it
          const scope = yield* Scope.fork(owner)
          const recording: Recording = {
            name,
            path,
            scope,
            file: undefined,
            ending: false,
            done: Deferred.makeUnsafe()
          }
          recordings.set(page.id, recording)
          const file = yield* record.pipe(
            Scope.provide(scope),
            restore,
            Effect.onError(() => {
              recordings.delete(page.id)
              return Scope.close(scope, Exit.void)
            })
          )
          recording.file = file
          yield* page.closed.pipe(
            Effect.andThen(end(recording, file)),
            Operation.detached,
            Effect.interruptible,
            Effect.forkIn(scope)
          )
        })
      ),
    stop: Effect.fnUntraced(function*(name, page) {
      const open = page === undefined ? undefined : recordings.get(page)
      // A page that closed has no id to ask by, and its name may be another page's by now
      const [id, recording] = open !== undefined && page !== undefined
        ? [page, open]
        : [...recordings].find(([, each]) => each.name === name && (each.ending || page === undefined)) ?? []
      if (id === undefined || recording === undefined) {
        return yield* refuse(`${name} isn't being recorded; strider video start records it`)
      }
      if (recording.file === undefined) return yield* refuse(`The video of ${name} is still starting`)
      yield* end(recording, recording.file)
      const exit = yield* Effect.exit(Deferred.await(recording.done))
      if (Deferred.isDoneUnsafe(recording.done) && recordings.get(id) === recording) recordings.delete(id)
      return yield* exit
    }),
    ended: (page) =>
      Effect.suspend(() => {
        const recording = recordings.get(page)
        return recording?.file === undefined ? Effect.void : end(recording, recording.file)
      }),
    renamed: (page, name) => {
      const recording = recordings.get(page)
      if (recording !== undefined) recording.name = name
    },
    finish: Effect.gen(function*() {
      stopping = true
      const all = [...recordings.values()]
      // One still starting has no file yet, and the session's scope ends it
      yield* Effect.forEach(all, (each) => each.file === undefined ? Effect.void : end(each, each.file), {
        discard: true
      })
      for (const each of all) {
        if (each.file === undefined) continue
        finished.push({ name: each.name, path: each.path, exit: yield* Effect.exit(Deferred.await(each.done)) })
      }
    }),
    finished
  }
}
