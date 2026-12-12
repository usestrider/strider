/**
 * Where trace recordings learn of operations: the span helper reports each one to the
 * recordings that cover its target, with the span it runs in. Ids are unique within the process,
 * so a recording matches an operation by the ids in its attributes.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as References from "effect/References"
import type * as Tracer from "effect/Tracer"
import type * as Engine from "./engine.ts"

/**
 * What an action acts on, for a recording's DOM snapshots: its locator's steps, and whether the value
 * it enters is a secret. A locator's actions provide it around their operation.
 */
export interface Subject {
  readonly steps: ReadonlyArray<Engine.Step>
  readonly secret: boolean
}

/** The subject of the operation starting, if it acts on one. */
export const CurrentSubject: Context.Reference<Option.Option<Subject>> = Context.Reference<Option.Option<Subject>>(
  "@usestrider/browser/internal/recorders/CurrentSubject",
  { defaultValue: () => Option.none() }
)

/** A viewer location, with one-based line and column numbers. */
export interface Location {
  readonly file: string
  readonly line: number
  readonly column: number
  readonly function: string
}

// Frame identity distinguishes an operation's own caller from an enclosing span with the same name.
const operationFrames = new WeakSet<References.StackFrame>()

/** Adds an operation's caller frame to Effect's chain. */
export const frame = (
  name: string,
  stack: () => string | undefined,
  parent: References.StackFrame | undefined
): References.StackFrame => {
  const frame = { name, stack, parent }
  operationFrames.add(frame)
  return frame
}

/** Whether the frame belongs to a library operation rather than a caller's span. */
export const isFrame = (frame: References.StackFrame | undefined): boolean =>
  frame !== undefined && operationFrames.has(frame)

/** A stack's file URL or native path in the same form used for source reads and directory comparisons. */
export const filePath = (file: string): string => {
  if (file.startsWith("file://")) {
    const url = new URL(file)
    file = decodeURIComponent(url.pathname)
    if (url.hostname !== "" && url.hostname !== "localhost") file = `//${url.hostname}${file}`
  }
  // A backslash is a separator in Windows paths, but a literal character in a POSIX filename.
  return /^\/?[A-Za-z]:[\\/]/.test(file) || file.startsWith("\\\\")
    ? file.replaceAll("\\", "/").replace(/^\/([A-Za-z]:)/, "$1")
    : file
}

/** A local V8 stack location; unavailable and non-file frames have no source to include. */
export const location = (stack: string): Omit<Location, "function"> | undefined => {
  const match = stack.match(/(?:\(|at )((?:file:\/\/|\/|[A-Za-z]:[\\/]).*):(\d+):(\d+)\)?$/)
  if (match === null) return undefined
  try {
    return { file: filePath(match[1]!), line: Number(match[2]), column: Number(match[3]) }
  } catch {
    return undefined
  }
}

/** Available caller frames, without Effect.fn's definition frames. */
const locations = (frame: References.StackFrame | undefined, name: string) => {
  const result: Array<Location> = []
  let own = false
  for (; frame !== undefined; frame = frame.parent) {
    if (frame.name.endsWith(" (definition)")) continue
    // Stack capture is optional; a custom tracer may supply an unavailable or throwing lazy stack.
    try {
      const stack = frame.stack()
      const parsed = stack === undefined ? undefined : location(stack)
      if (parsed === undefined) continue
      if (result.length === 0) own = isFrame(frame) && frame.name === name
      result.push({ ...parsed, function: frame.name })
    } catch {
      // A missing call site must not prevent the operation from running.
    }
  }
  return { stack: result, enclosingStack: own ? result.slice(1) : result }
}

/** One operation, as a recording sees it start. */
export interface Started {
  readonly name: string
  readonly stack: ReadonlyArray<Location>
  readonly enclosingStack: ReadonlyArray<Location>
  readonly attributes: Readonly<Record<string, unknown>>
  /** The operation's own span, or, when its span is suppressed, the span it runs in. */
  readonly span: Option.Option<Tracer.AnySpan>
  /** Whether `span` is the operation's own. */
  readonly own: boolean
  /** What it acts on, where it acts on an element. */
  readonly subject: Option.Option<Subject>
}

/** What a recording does around an operation it has begun to record. */
export interface Began {
  /** Runs before the operation, once every covering recording has begun it. */
  readonly before: Effect.Effect<void>
  /**
   * Runs once, as the operation, or a step of it, is about to write its first input or call to the browser, once its
   * target is found and ready: the moment an action acts.
   */
  readonly atInput?: Effect.Effect<void> | undefined
  /** Runs as the operation ends, before the caller sees its result. */
  readonly end: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>
}

/** A recorded operation's input hooks, not yet run. */
interface InputHook {
  fired: boolean
  readonly run: Effect.Effect<void>
}

/** The input hooks of the recorded operations the current one runs in. */
const InputHooks: Context.Reference<ReadonlyArray<InputHook>> = Context.Reference<ReadonlyArray<InputHook>>(
  "@usestrider/browser/internal/recorders/InputHooks",
  { defaultValue: () => [] }
)

/**
 * Runs the input hooks of the recorded operations the current one runs in that haven't run yet, through `apart`,
 * which runs them apart from the operation. They run uninterruptibly: a capture cut off midway would leave the page's
 * numbering of captures ahead of the recording's.
 */
export const atInput = (apart: (self: Effect.Effect<void>) => Effect.Effect<void>): Effect.Effect<void> =>
  Effect.flatMap(InputHooks, (hooks) => {
    const pending = hooks.filter((hook) => !hook.fired)
    if (pending.length === 0) return Effect.void
    for (const hook of pending) hook.fired = true
    return Effect.forEach(pending, (hook) => hook.run, { discard: true }).pipe(
      Effect.provideService(InputHooks, []),
      apart,
      Effect.uninterruptible
    )
  })

/** A live recording. */
export interface Recorder {
  readonly covers: (attributes: Readonly<Record<string, unknown>>) => boolean
  /**
   * The operation is about to begin. This runs synchronously, for every covering recording, before any of them does
   * work that waits, so each recording holds the operation from the same moment.
   */
  readonly begin: (started: Started) => Began
}

const recorders = new Set<Recorder>()

/** Adds a recording for the scope. */
export const register = (recorder: Recorder) =>
  Effect.acquireRelease(
    Effect.sync(() => void recorders.add(recorder)),
    () => Effect.sync(() => void recorders.delete(recorder))
  )

/** Runs an operation, reported to each recording that covers it; nothing is added when none does. */
export const observe = <A, E, R>(
  name: string,
  attributes: Readonly<Record<string, unknown>>,
  own: boolean,
  self: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    if (recorders.size === 0) return self
    const covering = [...recorders].filter((recorder) => recorder.covers(attributes))
    if (covering.length === 0) return self
    return Effect.gen(function*() {
      const span = yield* Effect.option(Effect.currentParentSpan)
      const subject = yield* CurrentSubject
      const locationsOf = locations(yield* References.CurrentStackFrame, name)
      const started: Started = { name, attributes, span, own, subject, ...locationsOf }
      // Every recording holds the operation before any of them waits on the browser for its own work
      const began = covering.map((recorder) => recorder.begin(started))
      for (const { before } of began) yield* before
      const inputs = began.flatMap(({ atInput }): Array<InputHook> =>
        atInput === undefined ? [] : [{ fired: false, run: atInput }]
      )
      const exit = yield* Effect.exit(
        inputs.length === 0 ? self : Effect.updateService(self, InputHooks, (hooks) => [...hooks, ...inputs])
      )
      for (const { end } of began) yield* end(exit)
      return yield* exit
    })
  })
