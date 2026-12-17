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
  /** Its page's id. */
  readonly page: string
  /** Its page's name, as the session last gave it. */
  name: string
  /** The file, by its directory's real path, so each file has one spelling. */
  readonly path: string
  readonly scope: Scope.Closeable
  /** The finished file's path, to run once the scope has closed; none while the recording is starting. */
  file: Effect.Effect<string, unknown> | undefined
  /** Whether it was asked to end, which one still starting does once it has started. */
  ending: boolean
  /** Whether its file is finished and in place. */
  written: boolean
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
    /** The file's one spelling: its directory's real path, and its name. */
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
  // Every recording whose file no one has asked for yet, in the order they started: a page recorded again keeps the
  // result of the one before, and only its last can still be going on
  const recordings = new Set<Recording>()
  const last = (is: (recording: Recording) => boolean) => [...recordings].findLast(is)
  const ofPage = (page: string) => last((each) => each.page === page)
  const finished: Array<Finished> = []
  let stopping = false
  const refuse = (message: string) => Effect.fail(new VideoRefused({ message }))

  /** Closes a recording that has started and gets its file, apart from what asked. */
  const settle = (recording: Recording, file: Effect.Effect<string, unknown>) =>
    Scope.close(recording.scope, Exit.void).pipe(
      Effect.andThen(file),
      Effect.exit,
      Effect.flatMap((exit) => {
        // A file this one replaced is no longer there to report; a failure still is
        for (const each of Exit.isSuccess(exit) ? recordings : []) {
          if (each !== recording && each.path === recording.path && each.written) recordings.delete(each)
        }
        recording.written = Exit.isSuccess(exit)
        return Deferred.done(recording.done, exit)
      }),
      Operation.detached,
      Effect.forkIn(owner),
      Effect.asVoid
    )

  /** Ends a recording, unless it's ending already, without waiting for its file. */
  const end = (recording: Recording) =>
    Effect.suspend(() => {
      if (recording.ending) return Effect.void
      recording.ending = true
      // One still starting is settled by its start
      return recording.file === undefined ? Effect.void : settle(recording, recording.file)
    }).pipe(Effect.uninterruptible)

  return {
    start: ({ name, page, path, record }) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          if (stopping) return yield* refuse("The session is stopping, so it records no more")
          const current = ofPage(page.id)
          if (current !== undefined && !(current.ending && Deferred.isDoneUnsafe(current.done))) {
            return yield* refuse(
              current.ending
                ? `The last video of ${name} is still being written to ${current.path}`
                : `${name} is already being recorded to ${current.path}; strider video stop finishes it`
            )
          }
          const other = last((each) => each.path === path && !Deferred.isDoneUnsafe(each.done))
          if (other !== undefined) {
            return yield* refuse(`${other.name} is being recorded to ${path}; give another --path`)
          }
          // Held from here, so a second start, at once, finds it
          const scope = yield* Scope.fork(owner)
          const recording: Recording = {
            page: page.id,
            name,
            path,
            scope,
            file: undefined,
            ending: false,
            written: false,
            done: Deferred.makeUnsafe()
          }
          recordings.add(recording)
          const file = yield* record.pipe(
            Scope.provide(scope),
            restore,
            Effect.onError((cause) => {
              recordings.delete(recording)
              return Effect.andThen(Scope.close(scope, Exit.void), Deferred.failCause(recording.done, cause))
            })
          )
          recording.file = file
          if (recording.ending) return yield* settle(recording, file)
          yield* page.closed.pipe(
            Effect.andThen(end(recording)),
            Operation.detached,
            Effect.interruptible,
            Effect.forkIn(scope)
          )
        })
      ),
    stop: Effect.fnUntraced(function*(name, page) {
      // A page that closed has no id to ask by, and its name may be another page's by now
      const recording = (page === undefined ? undefined : ofPage(page)) ??
        last((each) => each.name === name && (each.ending || page === undefined))
      if (recording === undefined) {
        return yield* refuse(`${name} isn't being recorded; strider video start records it`)
      }
      if (recording.file === undefined && !recording.ending) {
        return yield* refuse(`The video of ${name} is still starting`)
      }
      yield* end(recording)
      const exit = yield* Effect.exit(Deferred.await(recording.done))
      if (Deferred.isDoneUnsafe(recording.done)) recordings.delete(recording)
      return yield* exit
    }),
    ended: (page) =>
      Effect.suspend(() => {
        const recording = ofPage(page)
        return recording === undefined ? Effect.void : end(recording)
      }),
    renamed: (page, name) => {
      const recording = ofPage(page)
      if (recording !== undefined) recording.name = name
    },
    finish: Effect.gen(function*() {
      stopping = true
      const all = [...recordings]
      yield* Effect.forEach(all, end, { discard: true })
      const exits = yield* Effect.forEach(all, (each) => Effect.exit(Deferred.await(each.done)))
      for (const [index, each] of all.entries()) {
        const exit = exits[index]!
        // One that failed to start recorded nothing, and its own command says why
        if (each.file !== undefined && recordings.has(each)) finished.push({ name: each.name, path: each.path, exit })
      }
    }),
    finished
  }
}
